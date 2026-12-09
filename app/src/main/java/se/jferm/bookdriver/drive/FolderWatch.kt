package se.jferm.bookdriver.drive

import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.sync.withPermit
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import se.jferm.bookdriver.DiagLog
import se.jferm.bookdriver.auth.GoogleAuth

@Serializable
data class FolderRef(val id: String, val name: String)

/** settings.json in the hidden app folder, shared with the web player. */
@Serializable
data class SharedSettings(val version: Int = 1, val libraryFolder: FolderRef? = null, val updatedAt: Long = 0)

/**
 * Watches the audiobooks folder chosen in the web player: books you put in it (or its
 * subfolders) are added to the library when the app syncs, without picking them.
 * Needs the drive.readonly permission; without it, [needsPermission] names the folder so
 * the library can ask for it.
 */
class FolderWatch(
    private val drive: DriveApi,
    private val auth: GoogleAuth,
    private val importer: BookImporter,
) {
    private val json = Json { ignoreUnknownKeys = true }
    private val mutex = Mutex()

    private val _folder = MutableStateFlow<FolderRef?>(null)
    val folder: StateFlow<FolderRef?> = _folder

    /** Read the shared settings, then look for new books. Returns how many were added. */
    suspend fun scan(): Int = mutex.withLock {
        if (!se.jferm.bookdriver.Features.FOLDER_SYNC) return@withLock 0
        runCatching {
            val settings = drive.findAppDataFile(SETTINGS)?.let {
                json.decodeFromString(SharedSettings.serializer(), drive.downloadText(it.id))
            }
            val folder = settings?.libraryFolder
            _folder.value = folder
            importer.watchedFolderId = folder?.id
            if (folder == null || !auth.canReadDrive.value) return@runCatching 0
            importer.importFromFolder(walk(folder.id))
        }.onFailure { DiagLog.e(TAG, "audiobooks folder check failed", it) }.getOrDefault(0)
    }

    /** Audio files in the folder and its subfolders (a few levels deep, like the web player). */
    private suspend fun walk(rootId: String): List<DriveFile> {
        val audio = mutableListOf<DriveFile>()
        var queue = listOf(rootId)
        var folders = 0
        val gate = Semaphore(4)
        for (depth in 0 until 8) {
            if (queue.isEmpty()) break
            val batch = queue.take((400 - folders).coerceAtLeast(0))
            if (batch.isEmpty()) break
            folders += batch.size
            val results = coroutineScope {
                batch.map { id -> async { gate.withPermit { drive.listChildren(id) } } }.awaitAll()
            }
            val next = mutableListOf<String>()
            for (kids in results) {
                for (f in kids) {
                    if (f.isFolder) next += f.id else if (f.isAudio) audio += f
                }
            }
            queue = next
        }
        return audio
    }

    companion object {
        private const val SETTINGS = "settings.json"
        private const val TAG = "folder"
    }
}
