package se.jferm.bookdriver

import android.app.Application
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import okhttp3.OkHttpClient
import se.jferm.bookdriver.auth.GoogleAuth
import se.jferm.bookdriver.data.LibraryRepository
import se.jferm.bookdriver.data.Settings
import se.jferm.bookdriver.drive.BookImporter
import se.jferm.bookdriver.drive.DriveApi
import se.jferm.bookdriver.drive.FolderWatch
import se.jferm.bookdriver.drive.LibrarySync
import se.jferm.bookdriver.drive.ProgressSync
import se.jferm.bookdriver.drive.buildDriveHttpClient
import se.jferm.bookdriver.playback.SleepTimer

/** App-wide singletons, shared by the UI and the playback service (same process). */
class BookDriverApp : Application() {
    val appScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)

    lateinit var auth: GoogleAuth
        private set
    lateinit var library: LibraryRepository
        private set
    lateinit var settings: Settings
        private set

    // Deferred off Application.onCreate() so OkHttp/TLS and SensorManager setup don't slow cold start.
    val http: OkHttpClient by lazy { buildDriveHttpClient(auth) }
    val drive: DriveApi by lazy { DriveApi(http) }
    val importer: BookImporter by lazy { BookImporter(drive, library, appScope) }
    val progressSync: ProgressSync by lazy { ProgressSync(drive, library, appScope) }
    val librarySync: LibrarySync by lazy { LibrarySync(drive, library, appScope) }
    val folderWatch: FolderWatch by lazy { FolderWatch(drive, auth, importer) }
    val sleepTimer: SleepTimer by lazy { SleepTimer(this, settings) }

    override fun onCreate() {
        super.onCreate()
        // Kick off library JSON load on Dispatchers.IO immediately so it overlaps with Activity/Compose setup.
        library = LibraryRepository(this, appScope)
        auth = GoogleAuth(this, getSharedPreferences("auth", MODE_PRIVATE))
        settings = Settings(this)
        library.onLibraryChanged = { if (auth.account.value != null) librarySync.schedule() }
    }
}
