package se.jferm.bookdriver.playback

import androidx.annotation.OptIn
import androidx.media3.common.C
import androidx.media3.common.audio.AudioProcessor
import androidx.media3.common.audio.BaseAudioProcessor
import androidx.media3.common.util.UnstableApi
import java.nio.ByteBuffer
import java.nio.ByteOrder

/**
 * Mixes a constant noise floor (about -60 dBFS, far below road noise) into the output while
 * [enabled] says so.
 *
 * Some car stereos and some phones' Bluetooth stacks treat near-silence as "nothing playing":
 * they mute or suspend the stream and take a moment to pick it up again. Music is never quiet
 * long enough to trigger it, but narration is full of quiet gaps between words, so speech cuts
 * out every few seconds (Audible has the same problem). With a noise floor the stream never
 * looks silent. This runs before speed and skip-silence processing and stays well under the
 * skip-silence threshold, so neither is affected.
 */
@OptIn(UnstableApi::class)
class KeepAliveNoise(private val enabled: () -> Boolean) : BaseAudioProcessor() {

    private var seed = 0x2545F491

    override fun onConfigure(inputAudioFormat: AudioProcessor.AudioFormat): AudioProcessor.AudioFormat =
        when (inputAudioFormat.encoding) {
            C.ENCODING_PCM_16BIT, C.ENCODING_PCM_FLOAT -> inputAudioFormat
            else -> AudioProcessor.AudioFormat.NOT_SET // leave any other encoding untouched
        }

    override fun queueInput(inputBuffer: ByteBuffer) {
        val bytes = inputBuffer.remaining()
        if (bytes == 0) return
        val out = replaceOutputBuffer(bytes)
        val src = inputBuffer.order(ByteOrder.nativeOrder())
        when {
            !enabled() -> out.put(src)
            inputAudioFormat.encoding == C.ENCODING_PCM_16BIT -> {
                var x = seed
                val mod = PEAK + 1
                while (src.remaining() >= 2) {
                    x = x xor (x shl 13); x = x xor (x ushr 17); x = x xor (x shl 5)
                    val r1 = (x ushr 16) % mod
                    x = x xor (x shl 13); x = x xor (x ushr 17); x = x xor (x shl 5)
                    val r2 = (x ushr 16) % mod
                    val s = src.short.toInt() + (r1 - r2)
                    out.putShort(
                        when {
                            s < Short.MIN_VALUE -> Short.MIN_VALUE
                            s > Short.MAX_VALUE -> Short.MAX_VALUE
                            else -> s.toShort()
                        }
                    )
                }
                seed = x
                if (src.hasRemaining()) out.put(src)
            }
            else -> {
                var x = seed
                val mod = PEAK + 1
                val scale = 1f / 32768f
                while (src.remaining() >= 4) {
                    x = x xor (x shl 13); x = x xor (x ushr 17); x = x xor (x shl 5)
                    val r1 = (x ushr 16) % mod
                    x = x xor (x shl 13); x = x xor (x ushr 17); x = x xor (x shl 5)
                    val r2 = (x ushr 16) % mod
                    val f = src.float + (r1 - r2) * scale
                    out.putFloat(if (f < -1f) -1f else if (f > 1f) 1f else f)
                }
                seed = x
                if (src.hasRemaining()) out.put(src)
            }
        }
        out.flip()
    }

    companion object {
        const val PEAK = 80
    }
}
