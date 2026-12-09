package se.jferm.bookdriver.playback

import android.app.PendingIntent
import android.content.Intent
import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.os.Build
import android.view.KeyEvent
import androidx.annotation.OptIn
import androidx.media3.common.C
import androidx.media3.common.Format
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.DecoderReuseEvaluation
import androidx.media3.exoplayer.analytics.AnalyticsListener
import androidx.media3.exoplayer.audio.AudioSink
import androidx.media3.session.CommandButton
import androidx.media3.session.DefaultMediaNotificationProvider
import androidx.media3.session.LibraryResult
import androidx.media3.session.MediaLibraryService
import androidx.media3.session.MediaSession
import com.google.common.collect.ImmutableList
import com.google.common.util.concurrent.Futures
import com.google.common.util.concurrent.ListenableFuture
import com.google.common.util.concurrent.SettableFuture
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import se.jferm.bookdriver.BookDriverApp
import se.jferm.bookdriver.DiagLog
import se.jferm.bookdriver.R
import se.jferm.bookdriver.data.Book
import se.jferm.bookdriver.data.Library
import se.jferm.bookdriver.ui.MainActivity

/**
 * Background playback. Owns the player and the media session, which gives us the
 * notification and lock-screen controls, Bluetooth/headset buttons, Android Auto
 * browsing and playback resumption. The UI talks to it through a MediaController.
 */
@OptIn(UnstableApi::class)
class PlaybackService : MediaLibraryService() {

    private val app by lazy { application as BookDriverApp }
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private lateinit var player: BookPlayer
    private var session: MediaLibrarySession? = null
    private var ticks = 0

    /** Per book: the newest progress this player's position already reflects. */
    private val knownProgressAt = HashMap<String, Long>()

    /**
     * Per book: where this player last was when it loaded, saved or followed another device.
     * A save only counts as new listening if the player moved since then; otherwise a paused,
     * stale player (shut down in the background, say) would stamp its old position as the
     * newest and overwrite what you listened to elsewhere.
     */
    private val recorded = HashMap<String, Pair<Int, Long>>()
    @Volatile private var onBluetooth = false
    private val keepAlive = KeepAliveNoise { onBluetooth && app.settings.bluetoothKeepAlive.value }
    private var deviceCallback: AudioDeviceCallback? = null
    private var retries = 0
    private var lastRetryWindow = 0L
    private var retryJob: Job? = null
    private var saveTickerJob: Job? = null

    override fun onCreate() {
        super.onCreate()
        val exo = PlayerFactory.create(this, app.http, app.settings.pauseForOtherSounds.value, keepAlive)
        watchBluetooth()
        player = BookPlayer(exo, app.library, app.settings)
        player.beforeResume = ::checkDriveThenResume
        exo.addListener(ProgressListener())
        exo.addAnalyticsListener(AudioDiagnostics())

        val back = CommandButton.Builder(CommandButton.ICON_SKIP_BACK_10)
            .setDisplayName("Back 10 seconds")
            .setPlayerCommand(Player.COMMAND_SEEK_BACK)
            .setSlots(CommandButton.SLOT_BACK)
            .build()
        val forward = CommandButton.Builder(CommandButton.ICON_SKIP_FORWARD_30)
            .setDisplayName("Forward 30 seconds")
            .setPlayerCommand(Player.COMMAND_SEEK_FORWARD)
            .setSlots(CommandButton.SLOT_FORWARD)
            .build()

        val openApp = PendingIntent.getActivity(
            this, 0,
            Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        session = MediaLibrarySession.Builder(this, player, Callback())
            .setSessionActivity(openApp)
            .setMediaButtonPreferences(ImmutableList.of(back, forward))
            .build()

        setMediaNotificationProvider(
            DefaultMediaNotificationProvider.Builder(this).build().also { it.setSmallIcon(R.drawable.ic_notification) }
        )

        // Keep speed / skip-silence in step with settings.
        scope.launch { app.settings.speed.collect { exo.setPlaybackSpeed(it) } }
        scope.launch { app.settings.skipSilence.collect { exo.skipSilenceEnabled = it } }
        scope.launch {
            app.settings.bluetoothKeepAlive.collect { DiagLog.i(TAG, "Bluetooth keep-alive ${if (it) "on" else "off"}") }
        }
        scope.launch {
            app.settings.pauseForOtherSounds.collect {
                exo.setAudioAttributes(PlayerFactory.audioAttributes(it), /* handleAudioFocus = */ true)
            }
        }
        app.sleepTimer.attach(player, scope)
    }

    override fun onGetSession(controllerInfo: MediaSession.ControllerInfo): MediaLibrarySession? = session

    override fun onTaskRemoved(rootIntent: Intent?) {
        saveProgress()
        if (!player.playWhenReady || player.mediaItemCount == 0) {
            pauseAllPlayersAndStopSelf()
        }
    }

    /** Track whether audio is going to a Bluetooth device: the keep-alive only runs then. */
    private fun watchBluetooth() {
        val am = getSystemService(AudioManager::class.java) ?: return
        val btTypes = buildSet {
            add(AudioDeviceInfo.TYPE_BLUETOOTH_A2DP)
            if (Build.VERSION.SDK_INT >= 31) { add(AudioDeviceInfo.TYPE_BLE_HEADSET); add(AudioDeviceInfo.TYPE_BLE_SPEAKER) }
        }
        fun update() {
            val bt = am.getDevices(AudioManager.GET_DEVICES_OUTPUTS).filter { it.type in btTypes }
            val now = bt.isNotEmpty()
            if (now != onBluetooth) {
                onBluetooth = now
                DiagLog.i(TAG, if (now) "Bluetooth audio: ${bt.joinToString { it.productName }}" else "Bluetooth audio disconnected")
            }
        }
        update()
        val cb = object : AudioDeviceCallback() {
            override fun onAudioDevicesAdded(added: Array<out AudioDeviceInfo>?) = update()
            override fun onAudioDevicesRemoved(removed: Array<out AudioDeviceInfo>?) = update()
        }
        am.registerAudioDeviceCallback(cb, null)
        deviceCallback = cb
    }

    override fun onDestroy() {
        cancelRetry()
        deviceCallback?.let { getSystemService(AudioManager::class.java)?.unregisterAudioDeviceCallback(it) }
        saveProgress()
        app.progressSync.schedulePush(0)
        app.sleepTimer.detach()
        scope.cancel()
        session?.run {
            player.release()
            release()
        }
        session = null
        super.onDestroy()
    }

    // ---- progress --------------------------------------------------------------------

    private fun saveProgress(finished: Boolean? = null) {
        if (!::player.isInitialized) return
        val (bookId, track) = BookMedia.parse(player.currentMediaItem?.mediaId) ?: return
        if (player.playbackState == Player.STATE_IDLE && finished == null) return
        val pos = player.currentPosition
        if (finished == null) recorded[bookId]?.let { (t, p) -> if (t == track && kotlin.math.abs(p - pos) < 1_500) return }
        app.library.saveProgress(bookId, track, pos, finished)
        recorded[bookId] = track to pos
        app.library.progress.value[bookId]?.let { knownProgressAt[bookId] = it.updatedAt }
    }

    /**
     * Before resuming, pull progress from Drive (if we haven't just), and if another device
     * got further in this book since this player last knew, continue from there instead.
     * Otherwise the phone would resume from its own old position and then overwrite the
     * newer one in Drive.
     */
    private fun checkDriveThenResume(proceed: () -> Unit) {
        val book = player.currentBook()
        if (book == null || app.auth.account.value == null) { proceed(); return }
        scope.launch {
            if (app.progressSync.secondsSinceSync() > 15) {
                withTimeoutOrNull(2_500) { app.progressSync.syncNow() }
                    ?: DiagLog.i(TAG, "Drive check timed out, resuming from the local position")
            }
            if (followNewerProgress(book)) player.skipSmartRewind()
            proceed()
        }
    }

    private fun followNewerProgress(book: Book): Boolean {
        val p = app.library.progress.value[book.id] ?: return false
        if (p.finished || p.updatedAt <= (knownProgressAt[book.id] ?: Long.MAX_VALUE)) return false
        knownProgressAt[book.id] = p.updatedAt
        val here = book.globalMs(player.currentMediaItemIndex, player.currentPosition)
        val there = book.globalMs(p.trackIndex, p.positionMs)
        if (kotlin.math.abs(here - there) < 2_000) return false
        DiagLog.i(TAG, "continuing from another device: ${Library.formatClock(there)} (was ${Library.formatClock(here)})")
        player.seekTo(p.trackIndex.coerceIn(0, (player.mediaItemCount - 1).coerceAtLeast(0)), p.positionMs)
        recorded[book.id] = p.trackIndex to p.positionMs
        return true
    }

    private inner class ProgressListener : Player.Listener {
        override fun onIsPlayingChanged(isPlaying: Boolean) {
            if (isPlaying) {
                if (saveTickerJob?.isActive != true) {
                    saveTickerJob = scope.launch {
                        while (isActive) {
                            delay(10_000)
                            saveProgress()
                            if (++ticks % 3 == 0) app.progressSync.schedulePush(0)
                        }
                    }
                }
            } else {
                saveTickerJob?.cancel()
                saveTickerJob = null
                saveProgress()
                app.progressSync.schedulePush(5_000)
            }
        }

        override fun onMediaItemTransition(mediaItem: MediaItem?, reason: Int) {
            // A newly loaded book isn't progress; moving to the next file is.
            if (reason == Player.MEDIA_ITEM_TRANSITION_REASON_PLAYLIST_CHANGED) return
            saveProgress(finished = false)
        }

        override fun onPlaybackStateChanged(state: Int) {
            val now = android.os.SystemClock.elapsedRealtime()
            if (state == Player.STATE_BUFFERING) bufferingSince = now
            else if (bufferingSince != 0L) {
                val ms = now - bufferingSince
                bufferingSince = 0
                if (player.playWhenReady && ms > 300) DiagLog.i(TAG, "stalled ${ms} ms waiting for data")
            }
            when (state) {
                Player.STATE_READY -> {
                    cancelRetry()
                    val (bookId, track) = BookMedia.parse(player.currentMediaItem?.mediaId) ?: return
                    val d = player.duration
                    if (d != C.TIME_UNSET) app.library.updateTrackDuration(bookId, track, d)
                }
                Player.STATE_ENDED -> {
                    cancelRetry()
                    val (bookId, _) = BookMedia.parse(player.currentMediaItem?.mediaId) ?: return
                    DiagLog.i(TAG, "finished $bookId")
                    app.library.saveProgress(bookId, 0, 0, finished = true)
                    app.progressSync.schedulePush(0)
                }
            }
        }

        // What stopped the sound, for the diagnostics log: our own pause, another app taking
        // audio focus, Bluetooth disconnecting, or the network not keeping up.
        override fun onPlayWhenReadyChanged(playWhenReady: Boolean, reason: Int) {
            if (!playWhenReady) cancelRetry()
            val why = when (reason) {
                Player.PLAY_WHEN_READY_CHANGE_REASON_USER_REQUEST -> "user/controller"
                Player.PLAY_WHEN_READY_CHANGE_REASON_AUDIO_FOCUS_LOSS -> "audio focus lost"
                Player.PLAY_WHEN_READY_CHANGE_REASON_AUDIO_BECOMING_NOISY -> "headphones/Bluetooth disconnected"
                Player.PLAY_WHEN_READY_CHANGE_REASON_REMOTE -> "remote"
                Player.PLAY_WHEN_READY_CHANGE_REASON_END_OF_MEDIA_ITEM -> "end of item"
                Player.PLAY_WHEN_READY_CHANGE_REASON_SUPPRESSED_TOO_LONG -> "suppressed too long"
                else -> "reason $reason"
            }
            DiagLog.i(TAG, "${if (playWhenReady) "play" else "pause"} ($why)")
        }

        override fun onPlaybackSuppressionReasonChanged(reason: Int) {
            val why = when (reason) {
                Player.PLAYBACK_SUPPRESSION_REASON_NONE -> "none"
                Player.PLAYBACK_SUPPRESSION_REASON_TRANSIENT_AUDIO_FOCUS_LOSS -> "another app is using audio"
                Player.PLAYBACK_SUPPRESSION_REASON_UNSUITABLE_AUDIO_OUTPUT -> "unsuitable audio output"
                else -> "reason $reason"
            }
            DiagLog.i(TAG, "suppression: $why")
        }

        private var bufferingSince = 0L

        override fun onPlayerError(error: PlaybackException) {
            DiagLog.e(TAG, "player error ${error.errorCodeName}", error.cause ?: error)
            // Streaming hiccups (dropped connection, timeout, expired token) are usually
            // gone a moment later: pick up where we were, a few times, before giving up.
            val now = android.os.SystemClock.elapsedRealtime()
            if (now - lastRetryWindow > 120_000) { lastRetryWindow = now; retries = 0 }
            val network = error.errorCode in 2000..2999
            if (network && retries < 4 && player.playWhenReady) {
                retries++
                retryJob?.cancel()
                _retrying.value = true
                retryJob = scope.launch {
                    delay(1_500L * retries)
                    if (!player.playWhenReady) {
                        _retrying.value = false
                        return@launch
                    }
                    DiagLog.i(TAG, "retrying after ${error.errorCodeName} (#$retries)")
                    player.prepare()
                }
            } else {
                cancelRetry()
            }
        }
    }

    private fun cancelRetry() {
        retryJob?.cancel()
        retryJob = null
        _retrying.value = false
    }

    /** The output side of playback, which the player state never shows. */
    private inner class AudioDiagnostics : AnalyticsListener {
        private var lastUnderrunLog = 0L
        private var suppressed = 0

        override fun onAudioInputFormatChanged(eventTime: AnalyticsListener.EventTime, format: Format, decoderReuseEvaluation: DecoderReuseEvaluation?) =
            DiagLog.i(TAG, "audio in: ${format.sampleMimeType} ${format.sampleRate} Hz, ${format.channelCount} ch")

        override fun onAudioTrackInitialized(eventTime: AnalyticsListener.EventTime, audioTrackConfig: AudioSink.AudioTrackConfig) =
            DiagLog.i(TAG, "audio out: ${audioTrackConfig.sampleRate} Hz, buffer ${audioTrackConfig.bufferSize / 1024} KB")

        override fun onAudioUnderrun(eventTime: AnalyticsListener.EventTime, bufferSize: Int, bufferSizeMs: Long, elapsedSinceLastFeedMs: Long) {
            // Rate-limited: a struggling phone can underrun many times a second.
            val now = android.os.SystemClock.elapsedRealtime()
            if (now - lastUnderrunLog < 2_000) { suppressed++; return }
            val extra = if (suppressed > 0) " (+$suppressed more)" else ""
            DiagLog.i(TAG, "audio underrun: output ran dry, buffer $bufferSizeMs ms, ${elapsedSinceLastFeedMs} ms since last fed$extra")
            lastUnderrunLog = now; suppressed = 0
        }

        override fun onAudioSinkError(eventTime: AnalyticsListener.EventTime, audioSinkError: Exception) =
            DiagLog.e(TAG, "audio output error", audioSinkError)
    }

    // ---- session callback ------------------------------------------------------------

    /** Expand "book:<id>" into its tracks, starting where the listener left off. */
    private fun resolve(book: Book): MediaSession.MediaItemsWithStartPosition {
        val items = BookMedia.trackItems(book, app.drive, app.library.coversDir)
        val p = app.library.progress.value[book.id]
        knownProgressAt[book.id] = p?.updatedAt ?: 0
        val (index, pos) = if (p == null || p.finished) 0 to 0L
        else p.trackIndex.coerceIn(0, items.lastIndex) to p.positionMs
        recorded[book.id] = index to pos
        return MediaSession.MediaItemsWithStartPosition(items, index, pos)
    }

    private inner class Callback : MediaLibrarySession.Callback {
        override fun onGetLibraryRoot(
            session: MediaLibrarySession,
            browser: MediaSession.ControllerInfo,
            params: LibraryParams?,
        ): ListenableFuture<LibraryResult<MediaItem>> = Futures.immediateFuture(LibraryResult.ofItem(BookMedia.root(), params))

        override fun onGetChildren(
            session: MediaLibrarySession,
            browser: MediaSession.ControllerInfo,
            parentId: String,
            page: Int,
            pageSize: Int,
            params: LibraryParams?,
        ): ListenableFuture<LibraryResult<ImmutableList<MediaItem>>> {
            app.library.ensureLoaded()
            val progress = app.library.progress.value
            val books = app.library.books.value
                .sortedByDescending { progress[it.id]?.lastPlayedAt ?: it.addedAt }
                .map { BookMedia.browseItem(it) }
            return Futures.immediateFuture(LibraryResult.ofItemList(ImmutableList.copyOf(books), params))
        }

        override fun onGetItem(
            session: MediaLibrarySession,
            browser: MediaSession.ControllerInfo,
            mediaId: String,
        ): ListenableFuture<LibraryResult<MediaItem>> {
            val book = app.library.book(mediaId.removePrefix(BookMedia.BOOK_PREFIX))
            return Futures.immediateFuture(
                if (book != null) LibraryResult.ofItem(BookMedia.browseItem(book), null)
                else LibraryResult.ofError(LibraryResult.RESULT_ERROR_BAD_VALUE)
            )
        }

        override fun onSetMediaItems(
            mediaSession: MediaSession,
            controller: MediaSession.ControllerInfo,
            mediaItems: List<MediaItem>,
            startIndex: Int,
            startPositionMs: Long,
        ): ListenableFuture<MediaSession.MediaItemsWithStartPosition> {
            val id = mediaItems.firstOrNull()?.mediaId
            val book = id?.takeIf { it.startsWith(BookMedia.BOOK_PREFIX) }
                ?.let { app.library.book(it.removePrefix(BookMedia.BOOK_PREFIX)) }
            if (book != null) return Futures.immediateFuture(resolve(book))
            return super.onSetMediaItems(mediaSession, controller, mediaItems, startIndex, startPositionMs)
        }

        override fun onAddMediaItems(
            mediaSession: MediaSession,
            controller: MediaSession.ControllerInfo,
            mediaItems: List<MediaItem>,
        ): ListenableFuture<List<MediaItem>> {
            val out = mediaItems.flatMap { item ->
                val book = item.mediaId.takeIf { it.startsWith(BookMedia.BOOK_PREFIX) }
                    ?.let { app.library.book(it.removePrefix(BookMedia.BOOK_PREFIX)) }
                book?.let { BookMedia.trackItems(it, app.drive, app.library.coversDir) } ?: listOf(item)
            }
            return Futures.immediateFuture(out)
        }

        override fun onPlaybackResumption(
            mediaSession: MediaSession,
            controller: MediaSession.ControllerInfo,
            isForPlayback: Boolean,
        ): ListenableFuture<MediaSession.MediaItemsWithStartPosition> {
            // "Play" from a headset, car or the lock screen with nothing loaded: check Drive
            // first, so we resume where you last listened on any device.
            val future = SettableFuture.create<MediaSession.MediaItemsWithStartPosition>()
            scope.launch {
                app.library.awaitLoaded()
                if (app.auth.account.value != null) withTimeoutOrNull(2_500) { app.progressSync.syncNow() }
                val progress = app.library.progress.value
                val last = app.library.books.value
                    .filter { progress[it.id]?.finished != true }
                    .maxByOrNull { progress[it.id]?.lastPlayedAt ?: 0 }
                if (last == null) future.setException(UnsupportedOperationException("Nothing to resume"))
                else future.set(resolve(last))
            }
            return future
        }

        override fun onMediaButtonEvent(
            session: MediaSession,
            controllerInfo: MediaSession.ControllerInfo,
            intent: Intent,
        ): Boolean {
            @Suppress("DEPRECATION")
            val key = intent.getParcelableExtra<KeyEvent>(Intent.EXTRA_KEY_EVENT) ?: return false
            if (key.action != KeyEvent.ACTION_DOWN) return false
            return when (key.keyCode) {
                KeyEvent.KEYCODE_MEDIA_NEXT -> { player.jumpChapter(+1); true }
                KeyEvent.KEYCODE_MEDIA_PREVIOUS -> { player.jumpChapter(-1); true }
                else -> false
            }
        }
    }

    companion object {
        private const val TAG = "playback"
        private val _retrying = MutableStateFlow(false)
        /** True while [PlaybackService] is waiting to auto-retry a transient I/O error. */
        val retrying: StateFlow<Boolean> = _retrying.asStateFlow()
    }
}
