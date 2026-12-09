package se.jferm.bookdriver.data

import androidx.compose.runtime.Immutable
import kotlinx.serialization.Serializable

/** One audio file in Drive. A book has one (an .m4b) or many (a folder of .mp3s). */
@Immutable
@Serializable
data class Track(
    val fileId: String,
    val name: String,
    val mimeType: String,
    val size: Long,
    val durationMs: Long = 0,
)

/** A chapter starts at [startMs] inside track [trackIndex]. It ends where the next one starts. */
@Immutable
@Serializable
data class Chapter(
    val title: String,
    val trackIndex: Int,
    val startMs: Long,
)

@Serializable
enum class ImportStatus { IMPORTING, READY, FAILED }

@Immutable
@Serializable
data class Book(
    val id: String,
    val title: String,
    val author: String? = null,
    val series: String? = null,
    val seriesIndex: String? = null,
    val tracks: List<Track>,
    val chapters: List<Chapter> = emptyList(),
    val coverFile: String? = null,
    val addedAt: Long = System.currentTimeMillis(),
    val status: ImportStatus = ImportStatus.READY,
    val error: String? = null,
    /** Last local change, for merging the library across devices (newest wins). */
    val updatedAt: Long = 0,
) {
    private val trackOffsets: LongArray by lazy(LazyThreadSafetyMode.PUBLICATION) {
        LongArray(tracks.size + 1).also { offsets ->
            var sum = 0L
            for (i in tracks.indices) {
                offsets[i] = sum
                sum += tracks[i].durationMs
            }
            offsets[tracks.size] = sum
        }
    }

    val durationMs: Long get() = trackOffsets[tracks.size]

    val sizeBytes: Long by lazy(LazyThreadSafetyMode.PUBLICATION) { tracks.sumOf { it.size } }

    /** Chapters, falling back to one per track when the files carry none. */
    val effectiveChapters: List<Chapter> by lazy(LazyThreadSafetyMode.PUBLICATION) {
        chapters.ifEmpty {
            tracks.mapIndexed { i, t -> Chapter(Library.prettyTrackName(t.name, i), i, 0) }
        }
    }

    private val chapterStartsGlobal: LongArray by lazy(LazyThreadSafetyMode.PUBLICATION) {
        val chs = effectiveChapters
        LongArray(chs.size) { i ->
            val c = chs[i]
            trackOffsetMs(c.trackIndex) + c.startMs
        }
    }

    fun trackOffsetMs(trackIndex: Int): Long {
        if (trackIndex <= 0) return 0L
        return trackOffsets[trackIndex.coerceAtMost(tracks.size)]
    }

    fun globalMs(trackIndex: Int, positionMs: Long): Long = trackOffsetMs(trackIndex) + positionMs

    /** Map a book-wide position back to (track, position in track). */
    fun locate(globalMs: Long): Pair<Int, Long> {
        var remaining = globalMs.coerceAtLeast(0)
        for (i in tracks.indices) {
            val t = tracks[i]
            if (t.durationMs <= 0 || remaining < t.durationMs || i == tracks.lastIndex) {
                return i to remaining.coerceAtMost(if (t.durationMs > 0) t.durationMs else remaining)
            }
            remaining -= t.durationMs
        }
        return 0 to 0
    }

    fun chapterStartGlobal(index: Int): Long {
        val starts = chapterStartsGlobal
        return if (index in starts.indices) starts[index] else 0L
    }

    fun chapterEndGlobal(index: Int): Long {
        val starts = chapterStartsGlobal
        return if (index + 1 < starts.size) starts[index + 1] else durationMs
    }

    fun chapterIndexAt(trackIndex: Int, positionMs: Long): Int {
        val starts = chapterStartsGlobal
        if (starts.isEmpty()) return 0
        val target = globalMs(trackIndex, positionMs) + 250
        var lo = 0
        var hi = starts.lastIndex
        var found = 0
        while (lo <= hi) {
            val mid = (lo + hi) ushr 1
            if (starts[mid] <= target) {
                found = mid
                lo = mid + 1
            } else {
                hi = mid - 1
            }
        }
        return found
    }
}

@Immutable
@Serializable
data class Progress(
    val trackIndex: Int = 0,
    val positionMs: Long = 0,
    val updatedAt: Long = 0,
    val lastPlayedAt: Long = 0,
    val finished: Boolean = false,
)

object Library {
    private val leadingNumber = Regex("^\\s*\\d+[\\s._-]*")
    private val extension = Regex("\\.[A-Za-z0-9]{2,4}$")

    fun stripExtension(name: String) = name.replace(extension, "")

    /** "03 - The Hunt.mp3" → "The Hunt"; falls back to "Part N". */
    fun prettyTrackName(name: String, index: Int): String {
        val base = stripExtension(name).replace(leadingNumber, "").trim()
        return base.ifEmpty { "Part ${index + 1}" }
    }

    private val bookN = Regex("^(.*?)[\\s,:–-]*\\(?\\b(?:Book|Bok|Volume|Vol\\.?)\\s*(\\d+(?:\\.\\d+)?)\\)?\\s*$", RegexOption.IGNORE_CASE)

    /** "A Parade of Horribles, Book 8" → ("A Parade of Horribles", "8"). */
    fun splitSeriesIndex(title: String): Pair<String, String?> {
        val m = bookN.find(title.trim()) ?: return title.trim() to null
        val clean = m.groupValues[1].trim().trimEnd(',', ':', '-', '–').trim()
        return (clean.ifEmpty { title.trim() }) to m.groupValues[2]
    }

    /** "A Parade of Horribles - Dungeon Crawler Carl" with series "Dungeon Crawler Carl" → "A Parade of Horribles". */
    fun stripSeriesSuffix(title: String, series: String?): String {
        if (series.isNullOrBlank()) return title
        for (sep in listOf(" - ", " – ", ": ", " — ", ", ")) {
            val suffix = sep + series
            if (title.length > suffix.length + 1 && title.endsWith(suffix, ignoreCase = true)) {
                return title.dropLast(suffix.length).trim()
            }
        }
        return title
    }

    fun formatDuration(ms: Long): String {
        val totalMin = ms / 60_000
        val h = totalMin / 60
        val m = totalMin % 60
        return when {
            ms <= 0 -> "—"
            h > 0 -> "${h}h ${m}m"
            else -> "${m}m"
        }
    }

    fun formatClock(ms: Long): String {
        val s = (ms.coerceAtLeast(0)) / 1000
        val h = s / 3600
        val m = (s / 60) % 60
        val sec = s % 60
        return buildString(8) {
            if (h > 0) {
                append(h).append(':')
                if (m < 10) append('0')
            }
            append(m).append(':')
            if (sec < 10) append('0')
            append(sec)
        }
    }
}
