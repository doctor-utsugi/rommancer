package com.rommancer.sync

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.FileObserver
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.widget.Toast
import java.io.File
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit

/**
 * Uploads saves and savestates a few seconds after a game writes them, and asks the server every
 * 15 seconds whether the web app wants something (a sync now, roms to send, a list's games to download), like the Linux daemon.
 */
class WatchService : Service() {
    private val worker = Executors.newSingleThreadScheduledExecutor()
    private var observers: List<FileObserver> = emptyList()
    private var exts: List<String> = emptyList()
    private var pending: ScheduledFuture<*>? = null
    private lateinit var store: Store

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        store = Store(this)
        startInForeground()
        worker.execute { watch() }
        worker.scheduleWithFixedDelay({ poll() }, POLL_SECONDS, POLL_SECONDS, TimeUnit.SECONDS)
        worker.scheduleWithFixedDelay({ runCatching { gameCheck() } }, GAME_SECONDS, GAME_SECONDS, TimeUnit.SECONDS)
        // New system folders appear when roms arrive: look for them now and then
        worker.scheduleWithFixedDelay({ watch() }, RESCAN_MINUTES, RESCAN_MINUTES, TimeUnit.MINUTES)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (!store.linked || !store.watch) stopSelf()
        return START_STICKY
    }

    override fun onDestroy() {
        offlineSince = 0L
        observers.forEach { it.stopWatching() }
        worker.shutdownNow()
        super.onDestroy()
    }

    private fun engine() = SyncEngine(this, store)

    private fun watch() {
        val (dirs, saveExts) = runCatching { engine().watchTargets() }.getOrElse { return }
        exts = saveExts
        val folders = runCatching { engine().folderSaveTargets() }.getOrDefault(emptyList())
        observers.forEach { it.stopWatching() }
        observers = dirs.map { dir -> observer(dir).also { it.startWatching() } } + folders.map { dir -> folderObserver(dir).also { it.startWatching() } }
    }

    @Suppress("DEPRECATION")
    private fun observer(dir: File) = object : FileObserver(dir.path, CLOSE_WRITE or MOVED_TO) {
        override fun onEvent(event: Int, path: String?) {
            if (path != null && engine().isSaveFile(path.lowercase(), exts)) later()
        }
    }

    /** A 3DS save folder: any file written counts, and a new folder (a game's first save) is watched too */
    @Suppress("DEPRECATION")
    private fun folderObserver(dir: File) = object : FileObserver(dir.path, CLOSE_WRITE or MOVED_TO or CREATE) {
        override fun onEvent(event: Int, path: String?) {
            if (path == null || path.startsWith(".")) return
            if (event and (CREATE or MOVED_TO) != 0 && File(dir, path).isDirectory) worker.execute { watch() }
            if (event and (CLOSE_WRITE or MOVED_TO) != 0 || File(dir, path).isDirectory) later()
        }
    }

    /** Emulators write a save in several steps: wait until they have been quiet for a few seconds */
    @Synchronized
    private fun later() {
        pending?.cancel(false)
        pending = worker.schedule({
            runCatching {
                val sum = engine().sync()
                if (inGame && sum.savesUp + sum.statesUp > 0 && store.gameUpNote) note(getString(R.string.note_uploaded))
            }
        }, QUIET_SECONDS, TimeUnit.SECONDS)
    }

    @Volatile private var inGame = false

    /** An emulator came to the front: once, whether the game plays the server's latest save */
    private fun gameCheck() {
        val playing = Foreground.emulator(this) != null
        if (playing && !inGame) {
            val journeyNotice = Journeys(this, store).takeNotice()
            if (journeyNotice != null) { note(journeyNotice); store.addLog(journeyNotice) }
            else if (store.gameNote) note(
                if (offlineSince != 0L) getString(R.string.note_start_offline, java.text.DateFormat.getTimeInstance(java.text.DateFormat.SHORT).format(java.util.Date(offlineSince)))
                else getString(R.string.note_start_ok),
            )
        }
        inGame = playing
        SyncEngine.PAUSE_ROMS.set(playing && fetching.get())
    }

    private val fetching = java.util.concurrent.atomic.AtomicBoolean(false)
    @Volatile private var romsAt = 0L

    /** Downloads the lists' new games in a thread of its own; a failed try waits a few minutes, one a game cut does not */
    private fun fetchRoms() {
        if (store.romsWanted <= 0 || System.currentTimeMillis() < romsAt || Foreground.playing(this)) return
        if (!fetching.compareAndSet(false, true)) return
        SyncEngine.PAUSE_ROMS.set(false)
        Thread {
            try {
                val done = runCatching { engine().listRoms() }.getOrDefault(true)
                romsAt = if (done) System.currentTimeMillis() + ROMS_RETRY_MS else 0L
            } finally {
                SyncEngine.PAUSE_ROMS.set(false)
                fetching.set(false)
            }
        }.start()
    }

    /** A short note over the game */
    private fun note(text: String) = Handler(Looper.getMainLooper()).post { Toast.makeText(applicationContext, "Rommancer: $text", Toast.LENGTH_LONG).show() }

    private var fails = 0
    private var failFirst = 0L
    private val started = System.currentTimeMillis()

    private fun poll() {
        if (!store.linked) return stopSelf()
        val asked = engine().pollOrNull()
        if (asked == null) {
            // Offline once two polls in a row failed, dated from the first; not while the network comes up after start
            if (++fails == 1) failFirst = System.currentTimeMillis()
            if (fails >= 2 && offlineSince == 0L && System.currentTimeMillis() - started > 90_000) {
                offlineSince = failFirst
                showState()
            }
            return
        }
        fails = 0
        val n = asked.firstOrNull { it.startsWith("conflicts\t") }?.substringAfter('\t')?.toIntOrNull() ?: 0
        if (offlineSince != 0L || n != conflicts) {
            offlineSince = 0L
            conflicts = n
            showState()
        }
        // Saves held back while a game ran: fetched once it is closed
        val after = SyncEngine.HELD && !Foreground.playing(this)
        if ("sync" in asked) runCatching { engine().sync(); engine().prune() }
        else if (after) runCatching { engine().sync() }
        // Another device sent a save this one should have: saves only
        else if ("saves" in asked) runCatching { engine().sync() }
        // Long copies for the server run apart, so saves keep going up meanwhile
        if ("roms" in asked) { store.romsWanted = ROMS_TRIES; romsAt = 0L }
        fetchRoms()
        if ("pull" in asked) Thread { runCatching { engine().pulls() } }.start()
    }

    /** The ongoing notification says where the sync stands: fine, offline since when, or saves in conflict */
    private fun stateNotification(): Notification {
        val open = PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE)
        val text = when {
            offlineSince != 0L -> getString(R.string.state_offline, java.text.DateFormat.getTimeInstance(java.text.DateFormat.SHORT).format(java.util.Date(offlineSince)))
            conflicts > 0 -> resources.getQuantityString(R.plurals.state_conflicts, conflicts, conflicts)
            else -> getString(R.string.watch_text)
        }
        return Notification.Builder(this, CHANNEL)
            .setSmallIcon(if (offlineSince != 0L || conflicts > 0) android.R.drawable.stat_notify_error else android.R.drawable.stat_notify_sync)
            .setContentTitle(getString(R.string.app_title))
            .setContentText(text)
            .setStyle(Notification.BigTextStyle().bigText(text))
            .setContentIntent(open)
            .setOngoing(true)
            .build()
    }

    private fun showState() {
        runCatching { getSystemService(NotificationManager::class.java).notify(ID, stateNotification()) }
    }

    private fun startInForeground() {
        val nm = getSystemService(NotificationManager::class.java)
        if (Build.VERSION.SDK_INT >= 26) nm.createNotificationChannel(NotificationChannel(CHANNEL, getString(R.string.watch_channel), NotificationManager.IMPORTANCE_MIN))
        val notification = stateNotification()
        when {
            // A long-running watcher is "special use" on Android 14+; dataSync would be stopped after 6 hours
            Build.VERSION.SDK_INT >= 34 -> startForeground(ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
            Build.VERSION.SDK_INT >= 29 -> startForeground(ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
            else -> startForeground(ID, notification)
        }
    }

    companion object {
        private const val CHANNEL = "watch"
        private const val ID = 1
        private const val POLL_SECONDS = 15L
        private const val RESCAN_MINUTES = 10L
        private const val QUIET_SECONDS = 5L
        private const val GAME_SECONDS = 5L
        private const val ROMS_TRIES = 5
        private const val ROMS_RETRY_MS = 5 * 60_000L

        /** Since when the server cannot be reached (ms, 0 when it can), for the app's header */
        @Volatile var offlineSince = 0L
            private set

        /** Saves in conflict as the last poll said */
        @Volatile var conflicts = 0
            private set

        fun start(context: Context) {
            val store = Store(context)
            if (store.linked && store.watch) context.startForegroundService(Intent(context, WatchService::class.java))
        }

        fun stop(context: Context) = context.stopService(Intent(context, WatchService::class.java))
    }
}

/** Starts the save watcher when the console is switched on, and again after the app updates (which stops it) */
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action == Intent.ACTION_BOOT_COMPLETED || intent.action == Intent.ACTION_MY_PACKAGE_REPLACED) WatchService.start(context)
    }
}
