package se.jferm.bookdriver.drive

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import se.jferm.bookdriver.DiagLog
import se.jferm.bookdriver.data.LibraryRepository
import se.jferm.bookdriver.data.Progress

@Serializable
private data class ProgressFile(val version: Int = 2, val books: Map<String, Progress> = emptyMap())

/**
 * Mirrors listening progress to progress.json in the user's hidden appDataFolder, so it
 * follows them across devices and reinstalls. Book IDs are Drive file IDs, which are the
 * same on every device. Newest write per book wins.
 */
class ProgressSync(
    private val drive: DriveApi,
    private val repo: LibraryRepository,
    private val scope: CoroutineScope,
) {
    private val json = Json { ignoreUnknownKeys = true; encodeDefaults = true }
    private val mutex = Mutex()
    private var fileId: String? = null
    private var checkedDuplicates = false
    private var pending: Job? = null
    @Volatile private var lastSyncAt = 0L

    fun secondsSinceSync(): Long = (System.currentTimeMillis() - lastSyncAt) / 1000

    /**
     * Pull, merge, push. Always merging before writing means a book another device (the web
     * player, another phone) saved in the meantime is never overwritten. Safe to call often.
     */
    suspend fun syncNow() = mutex.withLock {
        runCatching {
            repo.awaitLoaded()
            val remote = pull()
            if (remote.isNotEmpty()) {
                val changed = repo.mergeRemoteProgress(remote)
                if (changed) DiagLog.i(TAG, "merged newer progress from Drive")
            }
            val local = repo.progress.value
            if (local != remote) push(local)
            lastSyncAt = System.currentTimeMillis()
        }.onFailure { DiagLog.e(TAG, "sync failed", it) }
    }

    /** Coalesce frequent local changes into one sync. */
    fun schedulePush(delayMs: Long = 30_000) {
        pending?.cancel()
        pending = scope.launch {
            delay(delayMs)
            syncNow()
        }
    }

    fun reset() {
        pending?.cancel()
        fileId = null
        checkedDuplicates = false
    }

    private suspend fun pull(): Map<String, Progress> {
        // Fast path: once we've verified there are no duplicates this session, download the cached
        // file id directly in 1 Drive round-trip instead of searching appDataFolder every time.
        val cachedId = fileId
        if (cachedId != null && checkedDuplicates) {
            try {
                return runCatching { json.decodeFromString(ProgressFile.serializer(), drive.downloadText(cachedId)).books }
                    .getOrElse { emptyMap() }
            } catch (e: DriveException) {
                if (e.code != 404) throw e
                fileId = null
            }
        }
        val copies = drive.findAppDataFiles(FILE_NAME)
        checkedDuplicates = true
        if (copies.isEmpty()) return emptyMap()
        fileId = copies.first().id
        // Normally one file. If two devices ever created it at once, merge every copy (newest
        // entry per book wins), keep the newest file and drop the rest.
        val merged = HashMap<String, Progress>()
        for (f in copies) {
            val books = runCatching { json.decodeFromString(ProgressFile.serializer(), drive.downloadText(f.id)).books }
                .getOrElse { emptyMap() } // older spike format or junk
            books.forEach { (id, p) -> if ((merged[id]?.updatedAt ?: -1) < p.updatedAt) merged[id] = p }
        }
        if (copies.size > 1) {
            DiagLog.i(TAG, "found ${copies.size} copies of $FILE_NAME in Drive, merging into one")
            copies.drop(1).forEach { runCatching { drive.delete(it.id) } }
            push(merged) // so the kept copy holds everything before the others are gone
        }
        return merged
    }

    private suspend fun push(map: Map<String, Progress>) {
        val text = json.encodeToString(ProgressFile.serializer(), ProgressFile(books = map))
        val id = fileId ?: drive.findAppDataFile(FILE_NAME)?.id
        if (id == null) {
            fileId = drive.createAppDataFile(FILE_NAME, text)
        } else {
            fileId = id
            drive.updateFileContent(id, text)
        }
    }

    companion object {
        private const val FILE_NAME = "progress.json"
        private const val TAG = "progress"
    }
}
