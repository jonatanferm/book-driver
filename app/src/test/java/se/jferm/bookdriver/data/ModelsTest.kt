package se.jferm.bookdriver.data

import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Test

class ModelsTest {

    @Test fun chapterLookupAndOffsetsAcrossTracks() {
        val book = Book(
            id = "b1",
            title = "Test",
            tracks = listOf(
                Track("t0", "01 - Intro.mp3", "audio/mpeg", 100, durationMs = 60_000),
                Track("t1", "02 - Middle.mp3", "audio/mpeg", 200, durationMs = 120_000),
                Track("t2", "03 - End.mp3", "audio/mpeg", 300, durationMs = 90_000),
            ),
        )
        assertEquals(270_000L, book.durationMs)
        assertEquals(600L, book.sizeBytes)
        assertEquals(0L, book.trackOffsetMs(0))
        assertEquals(60_000L, book.trackOffsetMs(1))
        assertEquals(180_000L, book.trackOffsetMs(2))
        assertEquals(listOf("Intro", "Middle", "End"), book.effectiveChapters.map { it.title })
        assertEquals(0, book.chapterIndexAt(0, 0))
        assertEquals(0, book.chapterIndexAt(0, 59_000))
        assertEquals(1, book.chapterIndexAt(0, 59_800)) // within 250 ms lookahead
        assertEquals(1, book.chapterIndexAt(1, 0))
        assertEquals(2, book.chapterIndexAt(2, 50_000))
        assertEquals(60_000L, book.chapterEndGlobal(0))
        assertEquals(180_000L, book.chapterEndGlobal(1))
        assertEquals(270_000L, book.chapterEndGlobal(2))
    }

    @Test fun bookSerializationRoundTripIgnoresLazyCaches() {
        val book = Book(
            id = "b2",
            title = "M4B",
            tracks = listOf(Track("f1", "book.m4b", "audio/mp4", 1024, durationMs = 100_000)),
            chapters = listOf(Chapter("Ch 1", 0, 0), Chapter("Ch 2", 0, 40_000)),
            addedAt = 1234L,
        )
        // Force lazy caches to evaluate before encoding.
        assertEquals(1, book.chapterIndexAt(0, 50_000))
        assertEquals(1024L, book.sizeBytes)

        val json = Json { ignoreUnknownKeys = true; encodeDefaults = true }
        val decoded = json.decodeFromString(Book.serializer(), json.encodeToString(Book.serializer(), book))
        assertEquals(book, decoded)
        assertEquals(1, decoded.chapterIndexAt(0, 50_000))
    }

    @Test fun formatClockFormatting() {
        assertEquals("0:00", Library.formatClock(-500))
        assertEquals("0:00", Library.formatClock(0))
        assertEquals("0:09", Library.formatClock(9_999))
        assertEquals("5:03", Library.formatClock(303_000))
        assertEquals("1:00:00", Library.formatClock(3_600_000))
        assertEquals("2:05:09", Library.formatClock((2 * 3600 + 5 * 60 + 9) * 1000L))
    }
}
