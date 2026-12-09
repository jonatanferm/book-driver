package se.jferm.bookdriver.playback

import android.content.Context
import android.net.Uri
import androidx.annotation.OptIn
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.util.UnstableApi
import androidx.media3.database.StandaloneDatabaseProvider
import androidx.media3.datasource.HttpDataSource
import androidx.media3.datasource.cache.CacheDataSource
import androidx.media3.datasource.cache.LeastRecentlyUsedCacheEvictor
import androidx.media3.datasource.cache.SimpleCache
import androidx.media3.datasource.okhttp.OkHttpDataSource
import androidx.media3.common.audio.AudioProcessor
import androidx.media3.exoplayer.DefaultLoadControl
import androidx.media3.exoplayer.DefaultRenderersFactory
import androidx.media3.exoplayer.audio.DefaultAudioSink
import androidx.media3.exoplayer.audio.DefaultAudioTrackBufferSizeProvider
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.media3.exoplayer.upstream.DefaultLoadErrorHandlingPolicy
import androidx.media3.exoplayer.upstream.LoadErrorHandlingPolicy
import okhttp3.OkHttpClient
import se.jferm.bookdriver.DiagLog
import se.jferm.bookdriver.data.Book
import se.jferm.bookdriver.drive.DriveApi
import java.io.File

/** Builds the ExoPlayer used by [PlaybackService]: Drive streaming through a local LRU cache. */
@OptIn(UnstableApi::class)
object PlayerFactory {
    const val SKIP_BACK_MS = 10_000L
    const val SKIP_FORWARD_MS = 30_000L
    private const val CACHE_BYTES = 768L * 1024 * 1024
    private const val LOAD_RETRY_COUNT = 8

    @Volatile private var cache: SimpleCache? = null

    /** One SimpleCache per process, ever (it locks its folder). */
    fun cache(context: Context): SimpleCache = cache ?: synchronized(this) {
        cache ?: SimpleCache(
            File(context.cacheDir, "media"),
            LeastRecentlyUsedCacheEvictor(CACHE_BYTES),
            StandaloneDatabaseProvider(context),
        ).also { cache = it }
    }

    /** Drop all cached audio, e.g. when the account signs out. Call off the main thread. */
    fun clearCache(context: Context) {
        val c = cache(context)
        c.keys.toList().forEach { runCatching { c.removeResource(it) } }
    }

    /**
     * Media3 pauses SPEECH content on a "may duck" focus loss and lowers the volume for
     * anything else. Cars grab transient focus a lot (often silently), and those pauses show
     * up as 0.5–2 s dropouts, so by default we present as music and get ducked instead.
     */
    fun audioAttributes(pauseForOtherSounds: Boolean): AudioAttributes =
        AudioAttributes.Builder()
            .setUsage(C.USAGE_MEDIA)
            .setContentType(if (pauseForOtherSounds) C.AUDIO_CONTENT_TYPE_SPEECH else C.AUDIO_CONTENT_TYPE_MUSIC)
            .build()

    // Spoken word is low bitrate: keep minutes, not seconds, buffered so tunnels and patchy
    // mobile data in a car don't stall playback. 10 min at 128 kb/s is under 10 MB.
    private fun loadControl() = DefaultLoadControl.Builder()
        .setBufferDurationsMs(
            /* minBufferMs = */ 3 * 60_000,
            /* maxBufferMs = */ 10 * 60_000,
            /* bufferForPlaybackMs = */ 1_000,
            /* bufferForPlaybackAfterRebufferMs = */ 2_000,
        )
        .setTargetBufferBytes(32 * 1024 * 1024)
        .setPrioritizeTimeOverSizeThresholds(true)
        .build()

    /**
     * The buffer between the player and the phone's audio output. ExoPlayer keeps it at a
     * fraction of a second, so any hiccup in feeding it (CPU busy with navigation, screen off,
     * battery saver, a hot phone on the dash) cuts the sound mid-word and resumes exactly
     * where it stopped. Two seconds of headroom costs nothing for an audiobook.
     */
    private val outputBuffer = DefaultAudioTrackBufferSizeProvider.Builder()
        .setMinPcmBufferDurationUs(1_500_000)
        .setTargetPcmBufferDurationUs(2_000_000)
        .setMaxPcmBufferDurationUs(3_000_000)
        .build()

    fun create(
        context: Context,
        http: OkHttpClient,
        pauseForOtherSounds: Boolean = false,
        keepAlive: KeepAliveNoise? = null,
    ): ExoPlayer {
        val renderers = object : DefaultRenderersFactory(context) {
            override fun buildAudioSink(context: Context, enableFloatOutput: Boolean, enableAudioTrackPlaybackParams: Boolean) =
                DefaultAudioSink.Builder(context)
                    .setEnableFloatOutput(enableFloatOutput)
                    .setEnableAudioTrackPlaybackParams(enableAudioTrackPlaybackParams)
                    .setAudioTrackBufferSizeProvider(outputBuffer)
                    .setAudioProcessors(listOfNotNull<AudioProcessor>(keepAlive).toTypedArray())
                    .build()
        }
        // Streamed bytes land in the cache, so rewinds and re-opens (and the moov box at
        // the end of a big .m4b) are served locally.
        val dataSource = CacheDataSource.Factory()
            .setCache(cache(context))
            .setUpstreamDataSourceFactory(OkHttpDataSource.Factory(http))
            .setFlags(CacheDataSource.FLAG_IGNORE_CACHE_ON_ERROR)
        val mediaSourceFactory = DefaultMediaSourceFactory(dataSource)
            .setLoadErrorHandlingPolicy(StreamingErrorPolicy())
        return ExoPlayer.Builder(context, renderers)
            .setMediaSourceFactory(mediaSourceFactory)
            .setAudioAttributes(audioAttributes(pauseForOtherSounds), /* handleAudioFocus = */ true)
            .setLoadControl(loadControl())
            .setHandleAudioBecomingNoisy(true)
            .setWakeMode(C.WAKE_MODE_NETWORK)
            .setSeekBackIncrementMs(SKIP_BACK_MS)
            .setSeekForwardIncrementMs(SKIP_FORWARD_MS)
            .build()
    }

    /**
     * Rides out transient Drive/mobile stream resets in the background without stopping
     * playback (Media3's default only retries 3 times over ~3 seconds).
     */
    private class StreamingErrorPolicy : DefaultLoadErrorHandlingPolicy(LOAD_RETRY_COUNT) {
        override fun getRetryDelayMsFor(loadErrorInfo: LoadErrorHandlingPolicy.LoadErrorInfo): Long {
            if (super.getRetryDelayMsFor(loadErrorInfo) == C.TIME_UNSET) return C.TIME_UNSET
            val err = loadErrorInfo.exception
            if (err is HttpDataSource.InvalidResponseCodeException && err.responseCode in setOf(404, 410)) {
                return C.TIME_UNSET
            }
            val delayMs = minOf(1_000L shl (loadErrorInfo.errorCount - 1).coerceAtMost(3), 8_000L)
            DiagLog.i("playback", "load retry #${loadErrorInfo.errorCount} in ${delayMs}ms (${err.javaClass.simpleName}: ${err.message})")
            return delayMs
        }
    }
}

/** Media IDs: "book:<id>" is a whole book (browse / resolve); "<id>#<n>" is track n of it. */
object BookMedia {
    const val BOOK_PREFIX = "book:"
    const val ROOT_ID = "root"

    fun trackId(bookId: String, index: Int) = "$bookId#$index"

    /** (bookId, trackIndex) from a track media ID. */
    fun parse(mediaId: String?): Pair<String, Int>? {
        if (mediaId == null) return null
        val hash = mediaId.lastIndexOf('#')
        if (hash <= 0) return null
        return mediaId.substring(0, hash) to (mediaId.substring(hash + 1).toIntOrNull() ?: return null)
    }

    fun coverUri(coversDir: File, book: Book): Uri? =
        book.coverFile?.let { File(coversDir, it) }?.takeIf { it.exists() }?.let { Uri.fromFile(it) }

    fun trackItems(book: Book, drive: DriveApi, coversDir: File): List<MediaItem> {
        val art = coverUri(coversDir, book)
        return book.tracks.mapIndexed { i, t ->
            MediaItem.Builder()
                .setMediaId(trackId(book.id, i))
                .setUri(drive.mediaUrl(t.fileId))
                .setCustomCacheKey(t.fileId)
                .setMediaMetadata(
                    MediaMetadata.Builder()
                        .setTitle(book.title)
                        .setArtist(book.author)
                        .setAlbumTitle(book.title)
                        .setArtworkUri(art)
                        .setIsBrowsable(false)
                        .setIsPlayable(true)
                        .setMediaType(MediaMetadata.MEDIA_TYPE_AUDIO_BOOK_CHAPTER)
                        .build()
                )
                .build()
        }
    }

    fun browseItem(book: Book): MediaItem =
        MediaItem.Builder()
            .setMediaId(BOOK_PREFIX + book.id)
            .setMediaMetadata(
                MediaMetadata.Builder()
                    .setTitle(book.title)
                    .setArtist(book.author)
                    .setIsBrowsable(false)
                    .setIsPlayable(true)
                    .setMediaType(MediaMetadata.MEDIA_TYPE_AUDIO_BOOK)
                    .build()
            )
            .build()

    fun root(): MediaItem =
        MediaItem.Builder()
            .setMediaId(ROOT_ID)
            .setMediaMetadata(
                MediaMetadata.Builder()
                    .setTitle("Library")
                    .setIsBrowsable(true)
                    .setIsPlayable(false)
                    .setMediaType(MediaMetadata.MEDIA_TYPE_FOLDER_AUDIO_BOOKS)
                    .build()
            )
            .build()
}
