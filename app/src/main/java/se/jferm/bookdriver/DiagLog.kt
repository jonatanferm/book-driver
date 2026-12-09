package se.jferm.bookdriver

import android.util.Log
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/**
 * On-screen + logcat diagnostics. Keeps a bounded ring buffer with O(1) append so
 * frequent HTTP/playback logs don't copy lists on every line.
 */
object DiagLog {
    private const val MAX_LINES = 500
    private val fmt = SimpleDateFormat("HH:mm:ss.SSS", Locale.US)
    private val buf = ArrayDeque<String>(MAX_LINES)

    fun i(tag: String, msg: String) {
        val line = synchronized(buf) {
            val ts = fmt.format(Date())
            "$ts [$tag] $msg".also {
                if (buf.size >= MAX_LINES) buf.removeFirst()
                buf.addLast(it)
            }
        }
        Log.i("BookDriver", line)
    }

    fun e(tag: String, msg: String, t: Throwable? = null) =
        i(tag, "ERROR $msg${t?.let { ": ${it.javaClass.simpleName}: ${it.message}" } ?: ""}")

    fun clear() {
        synchronized(buf) { buf.clear() }
    }

    fun dump(): String = synchronized(buf) { buf.joinToString("\n") }
}
