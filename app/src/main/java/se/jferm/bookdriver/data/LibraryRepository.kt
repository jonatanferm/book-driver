package se.jferm.bookdriver.data

import android.content.Context
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.flow.updateAndGet
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.builtins.MapSerializer
import kotlinx.serialization.builtins.serializer
import kotlinx.serialization.json.Json
import se.jferm.bookdriver.DiagLog
import java.io.File
import java.util.concurrent.atomic.AtomicBoolean

/**
 * The library lives in two small JSON files in app storage: the books (with their
 * tracks and chapters) and listening progress. Small enough to keep in memory and
 * rewrite on change; progress is mirrored to Drive by [se.jferm.bookdriver.drive.ProgressSync].
 */
class LibraryRepository(context: Context, private val scope: CoroutineScope) {
    companion object {
        /** Book ids from the first test build, when books were folders. Ignored everywhere. */
        const val LEGACY_PREFIX = "folder:"
    }


    private val json = Json { ignoreUnknownKeys = true; encodeDefaults = true }
    private val dir = File(context.filesDir, "library").apply { mkdirs() }
    val coversDir = File(dir, "covers").apply { mkdirs() }
    private val booksFile = File(dir, "books.json")
    private val progressFile = File(dir, "progress.json")
    private val removedFile = File(dir, "removed.json")
    private val writeLock = Mutex()
    private val booksDirty = AtomicBoolean(false)
    private val progressDirty = AtomicBoolean(false)
    private val removedDirty = AtomicBoolean(false)

    private val booksSerializer = ListSerializer(Book.serializer())
    private val progressSerializer = MapSerializer(String.serializer(), Progress.serializer())
    private val removedSerializer = MapSerializer(String.serializer(), Long.serializer())

    private val _books = MutableStateFlow(readBooks())
    val books: StateFlow<List<Book>> = _books

    @Volatile private var booksById: Map<String, Book> = emptyMap()
    @Volatile private var fileIds: Set<String> = emptySet()

    init {
        rebuildIndexes(_books.value)
    }

    private val _progress = MutableStateFlow(readProgress())
    val progress: StateFlow<Map<String, Progress>> = _progress

    /** Books removed on this device, by id → when. Synced so removals spread to other devices. */
    private val _removed = MutableStateFlow(readRemoved())
    val removed: StateFlow<Map<String, Long>> = _removed

    /** Called after local progress changes so the Drive mirror can be scheduled. */
    var onProgressChanged: (() -> Unit)? = null

    /** Called after a local library change (import finished, edit, removal). */
    var onLibraryChanged: (() -> Unit)? = null

    fun book(id: String): Book? = booksById[id]

    fun containsFile(fileId: String): Boolean = fileId in fileIds

    private fun rebuildIndexes(list: List<Book>) {
        val byId = HashMap<String, Book>(list.size)
        val files = HashSet<String>(list.size * 2)
        for (b in list) {
            byId[b.id] = b
            for (t in b.tracks) files.add(t.fileId)
        }
        booksById = byId
        fileIds = files
    }

    private fun updateBooks(transform: (List<Book>) -> List<Book>) {
        val updated = _books.updateAndGet(transform)
        rebuildIndexes(updated)
    }

    fun upsert(book: Book) {
        val stamped = book.copy(updatedAt = System.currentTimeMillis())
        _removed.update { it - stamped.id }
        updateBooks { list ->
            val i = list.indexOfFirst { it.id == stamped.id }
            if (i >= 0) list.toMutableList().also { it[i] = stamped } else list + stamped
        }
        persistBooks()
    }

    fun update(id: String, change: (Book) -> Book) {
        var changed = false
        val now = System.currentTimeMillis()
        updateBooks { list ->
            list.map { if (it.id == id) change(it).copy(updatedAt = now).also { changed = true } else it }
        }
        if (changed) { persistBooks(); onLibraryChanged?.invoke() }
    }

    fun updateTrackDuration(bookId: String, trackIndex: Int, durationMs: Long) {
        val book = book(bookId) ?: return
        val track = book.tracks.getOrNull(trackIndex) ?: return
        if (durationMs <= 0 || kotlin.math.abs(track.durationMs - durationMs) < 1500) return
        update(bookId) { b ->
            b.copy(tracks = b.tracks.mapIndexed { i, t -> if (i == trackIndex) t.copy(durationMs = durationMs) else t })
        }
    }

    fun remove(id: String) {
        val cover = book(id)?.coverFile
        updateBooks { list -> list.filterNot { it.id == id } }
        _progress.update { it - id }
        _removed.update { it + (id to System.currentTimeMillis()) }
        if (cover != null) deleteCoverAsync(cover)
        persistBooks()
        persistProgress()
        persistRemoved()
        onLibraryChanged?.invoke()
    }

    // ---- applying changes that came from another device (no change callbacks) ----------

    /** Add or replace a book exactly as another device saved it. */
    fun applyRemoteBook(book: Book) {
        _removed.update { it - book.id }
        updateBooks { list ->
            val i = list.indexOfFirst { it.id == book.id }
            if (i >= 0) list.toMutableList().also { it[i] = book } else list + book
        }
        persistBooks()
        persistRemoved()
    }

    /** A book removed on another device. */
    fun applyRemoteRemoval(id: String, at: Long) {
        val cover = book(id)?.coverFile
        updateBooks { list -> list.filterNot { it.id == id } }
        _progress.update { it - id }
        _removed.update { it + (id to at) }
        if (cover != null) deleteCoverAsync(cover)
        persistBooks()
        persistProgress()
        persistRemoved()
    }

    /** Apply a batch of remote books and removals with a single state update and single disk flush. */
    fun applyRemoteBatch(upserts: List<Book>, removals: List<Pair<String, Long>>) {
        if (upserts.isEmpty() && removals.isEmpty()) return
        val coversToDelete = removals.mapNotNull { (id, _) -> book(id)?.coverFile }
        val upsertMap = upserts.associateBy { it.id }
        val removeMap = removals.toMap()
        updateBooks { list ->
            val out = ArrayList<Book>(list.size + upserts.size)
            val seen = HashSet<String>(list.size)
            for (b in list) {
                if (b.id in removeMap) continue
                val replacement = upsertMap[b.id]
                if (replacement != null) { out.add(replacement); seen.add(b.id) }
                else out.add(b)
            }
            for (b in upserts) if (b.id !in seen && b.id !in removeMap) out.add(b)
            out
        }
        if (removeMap.isNotEmpty()) _progress.update { it - removeMap.keys }
        _removed.update { (it - upsertMap.keys) + removeMap }
        if (coversToDelete.isNotEmpty()) {
            scope.launch(Dispatchers.IO) { coversToDelete.forEach { File(coversDir, it).delete() } }
        }
        persistBooks()
        if (removeMap.isNotEmpty()) persistProgress()
        persistRemoved()
    }

    /** A cover downloaded from Drive: attach it without counting as a local edit. */
    fun attachCover(id: String, fileName: String) {
        updateBooks { list -> list.map { if (it.id == id) it.copy(coverFile = fileName) else it } }
        persistBooks()
    }

    fun saveProgress(bookId: String, trackIndex: Int, positionMs: Long, finished: Boolean? = null) {
        val now = System.currentTimeMillis()
        _progress.update { map ->
            val old = map[bookId] ?: Progress()
            map + (bookId to old.copy(
                trackIndex = trackIndex,
                positionMs = positionMs.coerceAtLeast(0),
                updatedAt = now,
                lastPlayedAt = now,
                finished = finished ?: old.finished,
            ))
        }
        persistProgress()
        onProgressChanged?.invoke()
    }

    fun setFinished(bookId: String, finished: Boolean) {
        val now = System.currentTimeMillis()
        _progress.update { map ->
            val old = map[bookId] ?: Progress()
            val reset = if (!finished) old.copy(trackIndex = 0, positionMs = 0) else old
            map + (bookId to reset.copy(finished = finished, updatedAt = now))
        }
        persistProgress()
        onProgressChanged?.invoke()
    }

    /** Merge progress from another device: newest write per book wins. Returns true if anything changed. */
    fun mergeRemoteProgress(remote: Map<String, Progress>): Boolean {
        var changed = false
        _progress.update { local ->
            val out = local.toMutableMap()
            remote.filterKeys { !it.startsWith(LEGACY_PREFIX) }.forEach { (id, r) ->
                val l = out[id]
                if (l == null || r.updatedAt > l.updatedAt) {
                    out[id] = r
                    changed = true
                }
            }
            out
        }
        if (changed) persistProgress()
        return changed
    }

    fun clearAll() {
        updateBooks { emptyList() }
        _progress.value = emptyMap()
        _removed.value = emptyMap()
        scope.launch(Dispatchers.IO) { coversDir.listFiles()?.forEach { it.delete() } }
        persistRemoved()
        persistBooks()
        persistProgress()
    }

    private fun deleteCoverAsync(coverFile: String) {
        scope.launch(Dispatchers.IO) { File(coversDir, coverFile).delete() }
    }

    // ---- persistence -----------------------------------------------------------------

    private fun readBooks(): List<Book> = runCatching {
        if (booksFile.exists()) json.decodeFromString(booksSerializer, booksFile.readText()) else emptyList()
    }.getOrElse { DiagLog.e("library", "couldn't read books.json", it); emptyList() }
        // An import interrupted by the app being killed would otherwise spin forever.
        .map { if (it.status == ImportStatus.IMPORTING) it.copy(status = ImportStatus.FAILED, error = "Import was interrupted") else it }
        .map { it.copy(title = Library.stripSeriesSuffix(it.title, it.series)) }

    private fun readProgress(): Map<String, Progress> = runCatching {
        if (progressFile.exists()) json.decodeFromString(progressSerializer, progressFile.readText()) else emptyMap()
    }.getOrElse { DiagLog.e("library", "couldn't read progress.json", it); emptyMap() }
        .filterKeys { !it.startsWith(LEGACY_PREFIX) }

    private fun readRemoved(): Map<String, Long> = runCatching {
        if (removedFile.exists()) json.decodeFromString(removedSerializer, removedFile.readText()) else emptyMap()
    }.getOrElse { emptyMap() }

    private fun persistRemoved() {
        if (removedDirty.compareAndSet(false, true)) {
            scope.launch(Dispatchers.IO) {
                writeLock.withLock {
                    while (removedDirty.compareAndSet(true, false)) {
                        atomicWrite(removedFile, json.encodeToString(removedSerializer, _removed.value))
                    }
                }
            }
        }
    }

    private fun persistBooks() {
        if (booksDirty.compareAndSet(false, true)) {
            scope.launch(Dispatchers.IO) {
                writeLock.withLock {
                    while (booksDirty.compareAndSet(true, false)) {
                        atomicWrite(booksFile, json.encodeToString(booksSerializer, _books.value))
                    }
                }
            }
        }
    }

    private fun persistProgress() {
        if (progressDirty.compareAndSet(false, true)) {
            scope.launch(Dispatchers.IO) {
                writeLock.withLock {
                    while (progressDirty.compareAndSet(true, false)) {
                        atomicWrite(progressFile, json.encodeToString(progressSerializer, _progress.value))
                    }
                }
            }
        }
    }

    private fun atomicWrite(target: File, text: String) {
        val tmp = File(target.parentFile, target.name + ".tmp")
        tmp.writeText(text)
        if (!tmp.renameTo(target)) {
            target.writeText(text)
            tmp.delete()
        }
    }
}
