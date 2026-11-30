package se.jferm.bookdriver

object Features {
    /**
     * Audiobooks folder sync needs drive.readonly, a restricted scope that's waiting on
     * Google's verification. Off until then: the app doesn't ask for it and doesn't scan.
     * Keep in step with FOLDER_SYNC in docs/listen/app.js.
     */
    const val FOLDER_SYNC = false
}
