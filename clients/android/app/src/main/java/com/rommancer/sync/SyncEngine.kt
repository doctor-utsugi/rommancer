package com.rommancer.sync

import android.content.Context
import android.os.Build
import android.os.Environment
import android.os.PowerManager
import java.io.File
import java.security.MessageDigest

/** Same protocol as clients/linux/rommancer-sync.sh: list roms and saves, let the server decide, move files. */
class SyncEngine(private val context: Context, private val store: Store, private val onProgress: (Progress) -> Unit = {}) {

    /**
     * Phase, count and the current file's share and size, for the progress screen; STEP of STEPS and STAGE (saves,
     * config, prune, roms, pulls) when it is part of a full sync
     */
    data class Progress(
        val phase: String, val done: Int = 0, val total: Int = 0, val detail: String = "", val fileShare: Float = 0f,
        val fileBytes: Long = 0L, val step: Int = 0, val steps: Int = 0, val stage: String = "",
    ) {
        val share: Float get() = if (total == 0) 0f else ((if (phase == "roms-download" || phase == "pulls") done - 1 + fileShare else done.toFloat()) / total).coerceIn(0f, 1f)
    }

    /**
     * A save in conflict here: MINE / THEIRS as people read them in the server's time zone ZONE, DEVICE where the
     * server's was made, SINCE when both last had the same save (empty: unknown), NEWER "device" or "server"
     */
    data class Conflict(val id: Int, val game: String, val kind: String, val mine: String, val theirs: String, val device: String, val zone: String, val since: String, val newer: String)

    /** A list this device may have; OWNER is empty for the user's own */
    data class DeviceList(val id: Int, val on: Boolean, val items: Int, val name: String, val owner: String)

    /** The lists offered (the device's first) and whether roms in no list are deleted */
    data class Lists(val prune: Boolean, val lists: List<DeviceList>)

    /** What having only some lists would delete here: FILES deleted, UPLOAD sent to the server first, BYTES of both */
    data class ListsDrop(val files: Int, val upload: Int, val bytes: Long)

    /** A system the server can send: GAMES sendable, BYTES their size, HERE of them on the device or queued, NEW_BYTES the size of the rest */
    data class BrowseSystem(val slug: String, val games: Int, val bytes: Long, val here: Int, val name: String, val newBytes: Long) {
        val fresh: Int get() = (games - here).coerceAtLeast(0)
    }

    /** A game the server can send; STATE "here", "queued" or "new" */
    data class BrowseGame(val id: String, val bytes: Long, val state: String, val system: String, val title: String)

    /** One page of games; TOTAL of the whole query */
    data class BrowsePage(val total: Int, val games: List<BrowseGame>)

    /** The games picked one by one, and whole systems with the games unticked inside them */
    data class BrowsePick(val games: Map<String, BrowseGame> = emptyMap(), val systems: Map<String, Set<String>> = emptyMap()) {
        val isEmpty: Boolean get() = games.isEmpty() && systems.isEmpty()

        fun ticked(g: BrowseGame) = g.state == "new" && (g.id in games || systems[g.system]?.let { g.id !in it } == true)

        /** Inside a ticked system a game is skipped or taken back; elsewhere it is picked or dropped */
        fun toggle(g: BrowseGame): BrowsePick {
            if (g.state != "new") return this
            val skip = systems[g.system] ?: return copy(games = if (g.id in games) games - g.id else games + (g.id to g))
            return copy(systems = systems + (g.system to if (g.id in skip) skip - g.id else skip + g.id))
        }

        /** 2 all ticked, 1 some, 0 none */
        fun state(slug: String): Int = when {
            systems[slug]?.isEmpty() == true -> 2
            slug in systems || games.values.any { it.system == slug } -> 1
            else -> 0
        }

        /** Ticking a system clears its single game ticks; an all-ticked one is unticked */
        fun toggle(slug: String): BrowsePick =
            if (state(slug) == 2) copy(systems = systems - slug)
            else copy(games = games.filterValues { it.system != slug }, systems = systems + (slug to emptySet()))

        /** Games and bytes, roughly: a whole system counts its share of new games (the review shows the server's check) */
        fun count(known: List<BrowseSystem>): Pair<Int, Long> {
            var n = games.size
            var bytes = games.values.sumOf { it.bytes }
            for ((slug, skip) in systems) {
                val s = known.firstOrNull { it.slug == slug } ?: continue
                val take = (s.fresh - skip.size).coerceAtLeast(0)
                n += take
                if (s.fresh > 0) bytes += s.newBytes * take / s.fresh
            }
            return n to bytes
        }

        fun body(): String = buildString {
            games.keys.forEach { append("game\t").append(it).append('\n') }
            for ((slug, skip) in systems) {
                append("system\t").append(slug).append('\n')
                skip.forEach { append("skip\t").append(it).append('\n') }
            }
        }
    }

    /**
     * The server's check of a pick: NEED what it adds, HAVE picked games already here or queued, PENDING what the
     * lists still download first, USABLE (null: space unknown) = FREE - KEPT; NOSPACE when an add was refused, ADDED
     * the games an add put in the device's picks; LIST_NAME the name a new list of it gets (null: no lists here)
     */
    data class BrowseCheck(
        val needBytes: Long, val needGames: Int, val have: Int, val pending: Long, val usable: Long?, val free: Long, val kept: Long,
        val fits: Boolean, val nospace: Boolean = false, val added: Int? = null, val listName: String? = null,
    )

    /** A list a selection can go into, ITEMS the games in it */
    data class BrowseList(val id: Int, val items: Int, val name: String)

    /** A selection saved as a list: ADDED new of GAMES, ON_DEVICE when the device has it; REFUSED says why nothing was saved */
    data class BrowseSaved(
        val check: BrowseCheck, val id: Int = 0, val added: Int = 0, val games: Int = 0, val onDevice: Boolean = false, val name: String = "",
        val refused: String? = null,
    )

    /** The account lacks the right to download games */
    class BrowseDenied : Exception("denied")

    private val root: File = Environment.getExternalStorageDirectory()
    private val dolphin = Dolphin(context, store)
    private val psp = PspSaves(root)
    private val cacheFile = File(context.filesDir, "hashes.tsv")
    private val cache = HashMap<String, Triple<Long, Long, String>>()

    /** The step of a full sync under way, stamped on every progress report */
    private var stage: Progress? = null

    private fun report(p: Progress) = onProgress(stage?.let { p.copy(step = it.step, steps = it.steps, stage = it.stage) } ?: p)

    /** What the server needs to register this device. */
    fun deviceHints(): Map<String, String> {
        val hints = mutableMapOf(
            "name" to Build.MODEL.replace('_', ' '),
            "firmware" to "android-esde",
            "root" to root.path,
            "model" to "${Build.MANUFACTURER} ${Build.MODEL}",
        )
        // RetroArch on Android keeps saves next to the content, one folder per core, unless told otherwise
        if (savesNextToRoms()) hints["overrides"] = """{"savesLayout":"rom-core"}"""
        return hints
    }

    /** The storage volumes: internal storage and each SD card */
    private fun volumes(): List<File> =
        (listOf(root) + context.getExternalFilesDirs(null).filterNotNull().map { File(it.path.substringBefore("/Android/")) }).distinct()

    /** The folder ES-DE was told to keep the roms in, when it is installed */
    private fun esdeRoms(): File? {
        val settings = File(root, "ES-DE/settings/es_settings.xml").takeIf { it.canRead() }?.readText().orEmpty()
        return Regex("<string name=\"ROMDirectory\" value=\"([^\"]+)\"").find(settings)?.groupValues?.get(1)
            ?.let(::File)?.takeIf { it.isAbsolute && it.isDirectory }
    }

    /**
     * What the server needs to tell where the roms are: the folder ES-DE names, else every folder of every volume
     * (three levels down, hidden ones and Android/ left out) with two subfolders or more, and what those hold
     */
    private fun romsFolderReport(): String {
        esdeRoms()?.let { return "told\t${it.path}\n" }
        val out = StringBuilder()
        fun visit(dir: File, depth: Int) {
            val subs = dir.listFiles()?.filter { it.isDirectory && !it.name.startsWith(".") }.orEmpty()
            if (subs.size >= 2) out.append("dir\t").append(dir.path).append('\t').append(subs.joinToString("/") { sub ->
                // name|files|ext=n,...: what the folder holds tells a system's folder from one only named like it
                val files = sub.listFiles()?.filter { it.isFile && !it.name.startsWith(".") }.orEmpty()
                val exts = files.groupingBy { it.extension.lowercase() }.eachCount().entries.sortedByDescending { it.value }.take(5)
                "${sub.name}|${files.size}|${exts.joinToString(",") { "${it.key}=${it.value}" }}"
            }).append('\n')
            if (depth < 3) subs.filter { it.name != "Android" }.forEach { visit(it, depth + 1) }
        }
        volumes().forEach { visit(it, 1) }
        return out.toString()
    }


    /**
     * What the app sees when it looks for roms, sent to the server so the web app can tell why a device lists none:
     * file access, storage volumes and their top folders, ES-DE's setting, and what the roms folder holds
     */
    private fun romsReport(romsDir: File?, romFiles: List<File>, version: String?, chosen: String?): String {
        val out = StringBuilder()
        fun line(s: String) = out.append(s).append('\n')
        line("app $version, Android ${Build.VERSION.RELEASE}, ${Build.MANUFACTURER} ${Build.MODEL}")
        line("all files access: ${Environment.isExternalStorageManager()}")
        val esde = File(root, "ES-DE/settings/es_settings.xml")
        line("es-de settings: ${esde.path} exists=${esde.exists()} readable=${esde.canRead()}")
        Regex("<string name=\"ROMDirectory\" value=\"([^\"]*)\"").find(runCatching { esde.readText() }.getOrDefault(""))?.let { line("es-de ROMDirectory: ${it.groupValues[1]}") }
        for (v in volumes()) {
            val top = v.listFiles()?.filter { it.isDirectory }?.map { it.name }?.sorted()
            line("volume ${v.path}: ${top?.size ?: "unreadable"} folders${top?.let { ": " + it.take(60).joinToString(", ") }.orEmpty()}")
        }
        line("roms folder chosen by the server: ${chosen?.trim()?.ifEmpty { null }}")
        line("roms folder used: ${romsDir?.path} exists=${romsDir?.isDirectory}")
        romsDir?.listFiles()?.filter { it.isDirectory && !it.name.startsWith(".") }?.sortedBy { it.name }?.take(80)?.forEach { sys ->
            val kids = sys.listFiles().orEmpty()
            val exts = kids.filter { it.isFile }.map { it.extension.lowercase() }.groupingBy { it }.eachCount()
            line("  ${sys.name}: ${kids.count { it.isFile }} files ${exts.entries.take(6).joinToString(" ") { "${it.key}=${it.value}" }}, ${kids.count { it.isDirectory }} folders")
        }
        line("roms listed: ${romFiles.size}")
        return out.toString()
    }

    private fun savesNextToRoms(): Boolean {
        val roms = (esdeRoms() ?: File(root, "ROMs")).listFiles() ?: return false
        return roms.any { system -> system.listFiles()?.any { it.isDirectory && it.list()?.any { n -> n.endsWith(".srm") || n.contains(".state") } == true } == true }
    }

    /**
     * Whether RetroArch keeps saves and states in a folder per core ("saves,states"), told by where they are: with a
     * flat layout Rommancer never writes in those folders. Its retroarch.cfg sits in Android/data, closed to this app
     */
    private fun retroArchSorted(): String? {
        fun sorted(dir: String, isSave: (String) -> Boolean) = File(root, dir).listFiles()?.any { sub ->
            sub.isDirectory && !sub.name.startsWith(".") && sub.list()?.any(isSave) == true
        } == true
        return listOfNotNull(
            "saves".takeIf { sorted("RetroArch/saves") { it.endsWith(".srm") } },
            "states".takeIf { sorted("RetroArch/states") { it.contains(".state") } },
        ).joinToString(",").ifEmpty { null }
    }

    // The screen, the background worker and the save watcher may all ask at once: one pass at a time
    fun sync(): Summary = locked { syncOnce() }

    private fun syncOnce(): Summary {
        val journeySummary = Journeys(context, store).sync()
        val server = store.server
        val api = Api(server, store.token ?: error("Not linked"))
        report(Progress("connecting"))
        loadCache()
        // The server keeps where the roms are, as found here, and which version of the app this is
        val version = runCatching { context.packageManager.getPackageInfo(context.packageName, 0).versionName }.getOrNull()
        val chosen = runCatching { api.text("/agent/roms-folder", "POST", romsFolderReport().toByteArray()) }.getOrNull()
        val roots = api.text("/agent/roots", headers = listOfNotNull(version?.let { "X-Client-Version" to it }, retroArchSorted()?.let { "X-RetroArch-Sorted" to it }).toMap()).lines().mapNotNull { l -> l.split('\t', limit = 2).takeIf { it.size == 2 } }
        val romsDir = roots.firstOrNull { it[0] == "roms" }?.get(1)?.let(::File)
        val saveDirs = roots.filter { it[0] == "saves" }.map { File(it[1]) }
        val exts = roots.firstOrNull { it[0] == "exts" }?.get(1)?.split(' ')?.filter { it.isNotBlank() }.orEmpty()

        val request = StringBuilder()
        CoreVersions.read().forEach { (name, version) -> request.append("core\t").append(name).append('\t').append(version).append('\n') }
        val romHashes = HashMap<String, String>()
        val romFiles = romsDir?.listFiles()?.filter { it.isDirectory && !it.name.startsWith(".") }
            ?.flatMap { system -> system.listFiles()?.filter { it.isFile && !it.name.startsWith(".") && isRom(it.name, exts) }.orEmpty() }.orEmpty()
        // What the frontends here run each system and game with (see Frontends)
        val frontends = Frontends(context, root)
        val frontendLines = runCatching { frontends.lines(romsDir) }.getOrDefault("")
        val log = romsReport(romsDir, romFiles, version, chosen) + frontends.notes.joinToString("") { "$it\n" }
        runCatching { api.text("/agent/log", "POST", log.toByteArray(), listOfNotNull(version?.let { "X-Client-Version" to it }).toMap()) }
        romFiles.forEachIndexed { index, rom ->
            if (index % 10 == 0) report(Progress("roms", index, romFiles.size))
            run {
                val hashes = if (rom.length() <= HASH_MAX) listOfNotNull(sha1(rom, 0), headerSize(rom).takeIf { it > 0 }?.let { sha1(rom, it) }) else emptyList()
                romHashes[rom.path] = hashes.joinToString(",")
                // rom, path, sha1, headerless sha1, size
                request.append("rom\t").append(rom.path).append('\t').append(hashes.getOrElse(0) { "" }).append('\t').append(hashes.getOrElse(1) { "" }).append('\t').append(rom.length()).append('\n')
            }
        }
        // 3DS roms' title ids, which name their games' save folders
        for (rom in romFiles) runCatching { CtrSaves.titleId(rom) }.getOrNull()?.let { request.append("tid\t").append(rom.path).append('\t').append(it).append('\n') }
        request.append(frontendLines)
        val listed = HashSet<String>()
        // Android/data may be listable but not readable: read through Shizuku or root, below
        saveDirs.filter { !it.path.contains("/Android/data/") }.forEach { dir ->
            // PSP save folders go whole, below
            dir.walkTopDown().filter { it.isFile && !it.name.startsWith(".") && isSave(it.name, exts) && !it.path.contains("/PSP/SAVEDATA/", ignoreCase = true) }.forEach { save ->
                // file, path, sha1, mtime (the server tells which emulator folder is in use by the newest one)
                val hash = runCatching { sha1(save, 0) }.getOrNull() ?: return@forEach
                if (listed.add(save.path)) request.append("file\t").append(save.path).append('\t').append(hash).append('\t').append(save.lastModified() / 1000).append('\n')
            }
        }
        // Roms kept in a folder of their own under their system (ROMs/snes/CURADA/game.smc): sent as "srom" when a save
        // of the same name is here, so those saves sync; the server leaves them out of the inventory (and any deletion)
        val saveNames = listed.mapTo(HashSet()) { File(it).name.replace(Regex("\\.state\\d*(\\.auto)?$", RegexOption.IGNORE_CASE), "").let { n -> if (n == File(it).name) n.substringBeforeLast('.') else n } }
        romsDir?.listFiles()?.filter { it.isDirectory && !it.name.startsWith(".") }?.forEach { system ->
            system.walkTopDown().maxDepth(3).onEnter { !it.name.startsWith(".") }
                .filter { it.isFile && it.parentFile != system && isRom(it.name, exts) && it.name.substringBeforeLast('.') in saveNames }
                .forEach { request.append("srom\t").append(it.path).append('\n') }
        }
        // Dolphin's GameCube saves: one .gci per save, in its own folder (shared with us) or an old shared-storage
        // one. Only to servers that know them (they list .gci among the save extensions)
        if (".gci" in exts) {
            runCatching { dolphin.saves() }.getOrDefault(emptyList()).forEach { save ->
                runCatching { sha1Of(save) }.onSuccess { request.append("file\t").append(save.path).append('\t').append(it).append('\n') }
            }
            Dolphin.legacySaves(root).forEach { save ->
                if (listed.add(save.path)) request.append("file\t").append(save.path).append('\t').append(sha1(save, 0)).append('\n')
            }
        }
        // PSP saves: one line per save folder ("<path>/"), and the SAVEDATA folders even when empty
        for (stick in runCatching { psp.sticks(saveDirs) }.getOrDefault(emptyList())) {
            request.append("dir\t").append(stick).append('\n')
            for (folder in psp.folders(stick)) runCatching { folderHash(folder) }.getOrNull()?.let { request.append("file\t").append(folder).append("/\t").append(it).append('\n') }
        }
        // 3DS saves: one line per game's save folder ("<path>/"), and the folder they go in even when empty
        for (titles in runCatching { CtrSaves.titleDirs(root) }.getOrDefault(emptyList())) {
            request.append("dir\t").append(titles.path).append('\n')
            for (folder in CtrSaves.folders(titles)) runCatching { folderHash(folder) }.getOrNull()?.let { request.append("file\t").append(folder).append("/\t").append(it).append('\n') }
        }
        // Standalone emulators' memory cards, in their own folders (those in Android/data through Shizuku). A folder
        // whose cards are named after the game's title is told as the emulator's setup ("setup<TAB>key<TAB>emulator
        // <TAB>saves<TAB>states<TAB>layout"), so the server knows them by the folder
        for (card in CARDS) {
            val dir = File(root, card.dir).path
            val files = cardFiles(dir).filter { (path) -> card.exts.any { path.lowercase().endsWith(it) } }
            if (card.emulator != null && (files.isNotEmpty() || dirExists(dir))) {
                request.append("setup\t").append(card.dir).append('\t').append(card.emulator).append('\t').append(dir).append("\t-\t").append(card.layout).append("\tnone\n")
            }
            for ((path, size, time) in files) {
                if (!listed.add(path)) continue
                val hash = cache[path]?.takeIf { it.first == size && it.second == time }?.third
                    ?: runCatching { sha1Of(readSave(path)) }.getOrNull()?.also { cache[path] = Triple(size, time, it) } ?: continue
                request.append("file\t").append(path).append('\t').append(hash).append('\n')
            }
        }
        saveCache()

        report(Progress("server"))
        // Free and total bytes of the shared storage: the server copies list roms only while a reserve is kept
        val space = runCatching { android.os.StatFs((romsDir ?: root).path).let { "${it.availableBytes} ${it.totalBytes}" } }.getOrDefault("")
        val pruneSent = store.pruneSet
        val plan = api.text(
            "/agent/sync", "POST", request.toString().toByteArray(),
            mapOf(
                "X-Allow-Pull" to if (store.allowPull) "1" else "0", "X-Space" to space, "X-Wifi-Bands" to WifiSetup.bands(context), "X-Probe" to "1",
                "X-Prune" to if (store.pruneRoms) "1" else "0", "X-Prune-Set" to if (pruneSent) "1" else "0",
            ),
        )
        if (pruneSent) store.pruneSet = false
        pruneAnswer(plan.lines().firstOrNull { it.startsWith("prune\t") })
        val sum = journeySummary
        // Games whose save or state arrived, for the notification
        val received = linkedSetOf<String>()
        plan.lines().firstOrNull { it.startsWith("backups\t") }?.substringAfter('\t')?.trim()?.toIntOrNull()?.let { store.backupsKeep = it }
        val steps = plan.lines().filter { it.isNotBlank() && !it.startsWith("probe\t") && !it.startsWith("backups\t") && !it.startsWith("prune\t") }
        val probes = plan.lines().filter { it.startsWith("probe\t") }.map { it.split('\t') }.filter { it.size >= 3 }
        // A game running keeps its save in memory and would write it back over one arriving now: those wait
        val playing = Foreground.playing(context)
        HELD = false
        for ((n, line) in steps.withIndex()) {
            report(Progress("transfer", n + 1, steps.size))
            val f = line.split('\t')
            if (playing && f[0] in HOLD) {
                HELD = true
                store.addLog("after the game: ${f.getOrElse(1) { "" }.substringAfterLast('/')}")
                continue
            }
            try {
                when (f[0]) {
                    "put" -> {
                        val headers = mapOf(
                            "X-Rom-B64" to Api.b64(f[2]), "X-Path-B64" to Api.b64(f[1]),
                            "X-Rom-Sha1" to (romHashes[f[2]] ?: ""), "X-Save-Exact" to (f.getOrNull(3) ?: "0"),
                        )
                        val reply = api.text("/agent/upload", "POST", readSave(f[1]), headers)
                        if (Summary.isState(f[1])) sum.statesUp++ else sum.savesUp++
                        for (r in reply.lines().map { it.split('\t') }) when {
                            // A new savestate: the server asks for its screenshot
                            r.size >= 3 && r[0] == "tput" -> runCatching { thumbPut(api, r[1], r[2]) }
                            // A memory card file it read now holds newer saves of other devices
                            r.size >= 3 && r[0] == "cget" -> if (runCatching { cardGet(api, r[1], r[2], r.getOrElse(3) { "-" }) }.getOrDefault(false)) {
                                sum.savesDown++
                                received += File(r[1]).nameWithoutExtension
                            }
                        }
                    }
                    "get" -> {
                        if (f[1].endsWith("/")) folderSave(api, f[1], f[2], f[3]) else api.download("/agent/file?v=${f[2]}", mapOf("X-Rom-B64" to Api.b64(f[3]), "X-Path-B64" to Api.b64(f[1])), File(f[1])) { tmp ->
                            val old = File(f[1])
                            if (old.isFile && !old.readBytes().contentEquals(tmp.readBytes())) backup(old.name, old.readBytes())
                        }
                        if (Summary.isState(f[1])) sum.statesDown++ else sum.savesDown++
                        received += File(f[3]).nameWithoutExtension
                    }
                    // Savestate screenshots: ours when the server lacks it, the server's beside a state it sent
                    "tput" -> thumbPut(api, f[1], f[2])
                    "tget" -> api.download("/agent/thumb?v=${f[2]}", emptyMap(), File(f[1]))
                    // A newer save is arriving: the game's resume state (its old memory, its old save inside) goes
                    // with the copies, so the next start opens the game with the save that arrived
                    "aside" -> File(f[1]).takeIf { it.isFile }?.let { state ->
                        backup(state.name, state.readBytes())
                        state.delete()
                        store.addLog("resume state put aside: ${state.name}")
                    }
                    "cget" -> if (cardGet(api, f[1], f[2], f.getOrElse(3) { "-" })) {
                        sum.savesDown++
                        received += File(f[1]).nameWithoutExtension
                    }
                }
            } catch (e: Exception) {
                sum.error("${f[0]} ${f.getOrElse(1) { "" }.substringAfterLast('/')}", e)
            }
        }
        // Roms no hash or name identified: the server reads their product code from the blocks it asks for
        for ((n, f) in probes.withIndex()) {
            report(Progress("identify", n + 1, probes.size))
            runCatching { probe(api, File(f[1]), f[2]) }
        }
        Notices.received(context, received.toList())
        val collections = runCatching { EsDe.write(context, api, root) }.getOrDefault(false)
        val named = if (!File(root, "ES-DE/settings").isDirectory) 0 else runCatching { api.text("/agent/names").lines() }.getOrNull()?.let { esNames(api, it) } ?: 0
        if (collections || named > 0) Notices.frontend(context, root, 0, collections, named)
        store.lastSyncAt = System.currentTimeMillis()
        store.addLog("sync: ${sum.savesUp + sum.statesUp} up, ${sum.savesDown + sum.statesDown} down, ${sum.errors} errors")
        return sum.also { keep(it) }
    }

    /** The summary of the last pass, for the Status screen */
    private fun keep(sum: Summary) {
        store.lastSummary = sum.encode()
        store.lastSummaryAt = System.currentTimeMillis()
    }

    /** One header probe: the 4 KiB blocks the server names ("start:count,..."), sent until it has what it needs */
    private fun probe(api: Api, file: File, first: String) {
        if (!file.isFile) return
        var ask = first
        java.io.RandomAccessFile(file, "r").use { raf ->
            var rounds = 0
            while (ask.isNotEmpty() && rounds++ < 12) {
                val body = java.io.ByteArrayOutputStream()
                for (r in ask.split(',')) {
                    val (start, count) = r.split(':').map { it.toLong() }
                    val len = (minOf(raf.length(), (start + count) * 4096) - start * 4096).coerceAtLeast(0).toInt()
                    val buf = ByteArray(len)
                    raf.seek(start * 4096)
                    raf.readFully(buf)
                    body.write(buf)
                }
                val reply = api.text("/agent/probe", "POST", body.toByteArray(), mapOf("X-Path-B64" to Api.b64(file.path), "X-Size" to raf.length().toString(), "X-Ranges" to ask))
                ask = reply.lines().firstOrNull { it.startsWith("need\t") }?.substringAfter('\t')?.trim() ?: ""
            }
        }
    }

    /**
     * What a sync is about to overwrite, kept first in Rommancer/backups on the shared storage (never beside the
     * saves, where an emulator could load it): the last copies the server's setting says, at most 256 MB of them
     */
    private fun backup(name: String, data: ByteArray) {
        val dir = File(root, "Rommancer/backups").apply { mkdirs() }
        val stamp = java.text.SimpleDateFormat("yyyyMMdd-HHmmss", java.util.Locale.ROOT).format(java.util.Date())
        File(dir, "$stamp-$name").writeBytes(data)
        var used = 0L
        dir.listFiles()?.sortedByDescending { it.lastModified() }?.forEachIndexed { i, f ->
            used += f.length()
            if (i >= store.backupsKeep || used > 256L * 1024 * 1024) f.delete()
        }
    }

    private fun readSave(path: String): ByteArray = when {
        Dolphin.isVirtual(path) -> dolphin.read(path)
        path.endsWith("/") -> psp.pack(path)
        path.contains("/Android/data/") -> Privileged.read(path) ?: throw java.io.FileNotFoundException(path)
        else -> File(path).readBytes()
    }

    /** A save folder's manifest hash (PSP, 3DS), kept while its files' sizes and times do not change; null when it is empty */
    private fun folderHash(folder: String): String? {
        val entries = psp.entries(folder)
        val sig = psp.signature(entries) ?: return null
        val key = "${folder.trimEnd('/')}/"
        cache[key]?.let { (size, time, hash) -> if (size == sig.first && time == sig.second) return hash }
        return psp.hash(entries)?.also { cache[key] = Triple(sig.first, sig.second, it) }
    }

    /** A save folder the server sent whole (a 3DS game's): the one here goes with the copies first */
    private fun folderSave(api: Api, path: String, version: String, rom: String) {
        val data = api.bytes("/agent/file?v=$version", mapOf("X-Rom-B64" to Api.b64(rom), "X-Path-B64" to Api.b64(path))) ?: error("empty save folder")
        if (psp.entries(path).isNotEmpty()) psp.pack(path).takeIf { !it.contentEquals(data) }?.let { backup(File(rom).nameWithoutExtension + ".tar", it) }
        psp.write(path, data)
        cache.remove(path)
    }

    /**
     * Whether a whole memory card may be written: only when Shizuku can tell that no emulator that may hold it is
     * running (the app owning its folder in Android/data, RetroArch for the shared storage)
     */
    private fun cardFree(path: String): Boolean {
        if (!Privileged.ready) return false
        val owner = Regex("/Android/data/([^/]+)/").find(path)?.groupValues?.get(1)
        return (listOfNotNull(owner) + RETROARCH).none { Privileged.running(it) }
    }

    /** A PSP save folder the server sent, written only if the folder is still the one it read (EXPECT) */
    private fun folderGet(api: Api, path: String, expect: String, rom: String): Boolean {
        val data = api.bytes("/agent/card?expect=$expect", mapOf("X-Path-B64" to Api.b64(path), "X-Rom-B64" to Api.b64(rom)))
        if (data == null || data.isEmpty()) return false
        cache.remove(path)
        val now = folderHash(path) ?: "-"
        if (now != expect) return false
        if (now != "-") runCatching { backup(File(path.trimEnd('/')).name + ".tar", psp.pack(path)) }
        psp.write(path, data)
        cache.remove(path)
        runCatching { api.text("/agent/card/ack?sha=${folderHash(path)}", "POST", ByteArray(0), mapOf("X-Path-B64" to Api.b64(path))) }
        return true
    }

    /**
     * A memory card file with the server's newer saves ("cget"), written only if it is still the one the server
     * read (EXPECT, "-" for none). Dolphin's .gci files (one save each: Dolphin only writes back the saves a game
     * changed) and PSP save folders always; whole cards (PS1, PS2, Dolphin's .raw images) only when no emulator that
     * may hold one is running (cardFree).
     */
    private fun cardGet(api: Api, path: String, expect: String, rom: String): Boolean {
        if (path.endsWith("/")) return folderGet(api, path, expect, rom)
        if (!path.lowercase().endsWith(".gci") && !cardFree(path)) return false
        val data = api.bytes("/agent/card?expect=$expect", mapOf("X-Path-B64" to Api.b64(path), "X-Rom-B64" to Api.b64(rom)))
        if (data == null || data.isEmpty()) return false
        val now = try {
            sha1Of(readSave(path))
        } catch (_: java.io.FileNotFoundException) {
            "-"
        }
        if (now != expect) return false
        if (now != "-") runCatching { backup(path.substringAfterLast('/'), readSave(path)) }
        if (Dolphin.isVirtual(path)) dolphin.write(path, data)
        else if (path.contains("/Android/data/")) { if (!Privileged.write(path, data)) return false }
        else {
            val file = File(path)
            file.parentFile?.mkdirs()
            val tmp = File("$path.rommancer-tmp")
            tmp.writeBytes(data)
            if (!tmp.renameTo(file)) { tmp.copyTo(file, overwrite = true); tmp.delete() }
        }
        // Told at once: a game saved on it before the next sync is then this device's newer save
        runCatching { api.text("/agent/card/ack?sha=${sha1Of(data)}", "POST", ByteArray(0), mapOf("X-Path-B64" to Api.b64(path))) }
        return true
    }

    /** Files in a folder with their size and time (seconds); one in Android/data only through Shizuku */
    private fun cardFiles(dir: String): List<Triple<String, Long, Long>> = when {
        dir.contains("/Android/data/") -> if (Privileged.ready) Privileged.stats(dir) else emptyList()
        else -> File(dir).listFiles()?.filter { it.isFile }?.map { Triple(it.path, it.length(), it.lastModified() / 1000) }.orEmpty()
    }

    private fun dirExists(dir: String) = if (dir.contains("/Android/data/")) Privileged.ready && Privileged.isDir(dir) else File(dir).isDirectory

    private fun sha1Of(data: ByteArray): String = MessageDigest.getInstance("SHA-1").digest(data).joinToString("") { "%02x".format(it) }

    /** A Dolphin save's hash, from the cache while its size and time are unchanged */
    private fun sha1Of(save: Dolphin.Save): String {
        cache[save.path]?.let { (size, mtime, hash) -> if (size == save.size && mtime == save.modified) return hash }
        return sha1Of(dolphin.read(save.path)).also { cache[save.path] = Triple(save.size, save.modified, it) }
    }

    private fun thumbPut(api: Api, path: String, version: String) {
        val file = File(path)
        if (file.isFile && file.length() <= THUMB_MAX) api.text("/agent/thumb?v=$version", "POST", file.readBytes())
    }

    // ---------- roms that are in none of this device's lists ----------

    /** The web app changed the setting ("prune<TAB>value<TAB>files<TAB>bytes"): off applies at once, on waits for the user */
    private fun pruneAnswer(line: String?) {
        val f = line?.split('\t') ?: run { store.pruneAsk = null; return }
        if (f.getOrNull(1) == "1") store.pruneAsk = "${f.getOrElse(2) { "0" }}\t${f.getOrElse(3) { "0" }}"
        else { store.pruneAsk = null; store.pruneRoms = false; store.pruneHold = null; store.pruneSet = true }
    }

    /** A change made here, or the answer to one made in the web app; the server hears it at once */
    fun pruneSet(on: Boolean): Summary {
        store.pruneRoms = on
        store.pruneSet = true
        store.pruneAsk = null
        store.pruneIntro = true
        if (!on) store.pruneHold = null
        return sync()
    }

    /**
     * Deletes the roms the server names as in no list (only with the setting on, only inside the roms folder). A
     * deletion of more than half of the roms waits in pruneHold for the user (pruneConfirm).
     */
    fun prune(): Summary = locked {
        val sum = Summary()
        if (!store.pruneRoms || store.pruneAsk != null) return sum
        report(Progress("prune"))
        val api = Api(store.server, store.token ?: error("Not linked"))
        val roms = api.text("/agent/roots").lines().mapNotNull { l -> l.split('\t', limit = 2).takeIf { it.size == 2 && it[0] == "roms" } }.firstOrNull()?.get(1)?.trimEnd('/') ?: return sum
        val plan = api.text("/agent/prune").lines().map { it.split('\t') }
        plan.firstOrNull { it[0] == "hold" && it.size >= 3 }?.let { h ->
            store.pruneHold = "${h[1]}\t${h[2]}"
            store.addLog("prune: ${h[1]} roms waiting for confirmation")
            return sum
        }
        store.pruneHold = null
        val gone = mutableListOf<String>()
        for (f in plan) {
            if (f[0] != "del" || f.size < 2 || !f[1].startsWith("$roms/") || f[1].removePrefix("$roms/").count { it == '/' } < 1) continue
            val file = File(f[1])
            if (file.isFile && file.delete()) gone += file.path
        }
        if (gone.isEmpty()) return sum
        store.pruned = store.pruned + gone
        store.addLog("prune: ${gone.size} roms in no list deleted")
        sum.gamesDeleted = gone.size
        return sum
    }

    /** The user confirmed a held deletion */
    fun pruneConfirm(): Summary {
        val hold = store.pruneHold ?: return Summary()
        Api(store.server, store.token ?: error("Not linked")).text("/agent/prune/confirm", "POST", ByteArray(0), mapOf("X-Count" to hold.substringBefore('\t')))
        store.pruneHold = null
        return prune()
    }

    /** Saves and states of the deleted roms: removed once a sync went through without errors (they are on the server) */
    fun pruneClean(): Summary {
        val gone = store.pruned
        if (gone.isEmpty()) return Summary()
        val sum = sync()
        if (sum.errors > 0) return sum
        val api = Api(store.server, store.token ?: error("Not linked"))
        val files = api.text("/agent/prune/saves", "POST", gone.joinToString("\n").toByteArray()).lines().mapNotNull { l -> l.split('\t').takeIf { it.size >= 2 && it[0] == "file" }?.get(1) }
        val n = files.count { File(it).let { f -> f.isFile && f.delete() } }
        store.pruned = emptyList()
        store.addLog("prune: $n save files of deleted roms removed")
        sum.savesCleaned = n
        return sum.also { keep(it) }
    }

    /** The server's names on the lists' games ES-DE knows only by file name (META: "meta" lines) */
    private fun esNames(api: Api, meta: List<String>): Int = runCatching {
        val romsDir = api.text("/agent/roots").lines().firstOrNull { it.startsWith("roms\t") }?.substringAfter('\t')
        EsDe.names(root, romsDir, EsDe.parseMeta(meta)).also { if (it > 0) store.addLog("es-de: $it games named") }
    }.onFailure { store.addLog("es-de: names: ${it.message}") }.getOrDefault(0)

    /** Roms of the lists assigned to this device that are not here yet; never deletes anything */
    fun roms(): Summary {
        STOP_ROMS.set(false)
        return locked { synchronized(ROMS) { romsOnce() } }.also { keep(it) }
    }

    /**
     * The lists' new games, when the server tells of them: apart from the passes, so saves keep syncing, and giving way
     * to a game. False when one cut it short, to go on once it is closed
     */
    fun listRoms(): Boolean {
        STOP_ROMS.set(false)
        // Taken off first: the server may tell of more games while these download
        val left = store.romsWanted - 1
        store.romsWanted = left
        val sum = runCatching { awake { synchronized(ROMS) { romsOnce() } } }.getOrNull()
        if (PAUSE_ROMS.get()) { if (store.romsWanted == left) store.romsWanted = left + 1; return false }
        if (sum != null) {
            keep(sum)
            if (store.romsWanted == left && (sum.errors == 0 || sum.noSpace != null)) store.romsWanted = 0
        }
        return true
    }

    private fun romsOnce(): Summary = try { romsPass() } finally { LIVE = null }

    // Every screen sees a rom download, whoever started it (the background worker or the save watcher)
    private fun romsProgress(p: Progress) {
        LIVE = p
        report(p)
    }

    private fun romsPass(): Summary {
        val sum = Summary()
        val api = Api(store.server, store.token ?: error("Not linked"))
        romsProgress(Progress("roms-plan"))
        // Measured live, so the plan's budget is the one a browse check accepted
        val space = runCatching { spaceOf(api) }.getOrNull()
        val lines = api.text("/agent/roms?meta=1", headers = listOfNotNull(space?.let { "X-Space" to it }).toMap()).lines()
        val plan = lines.mapNotNull { l -> l.split('\t').takeIf { it.size >= 4 && it[0] == "rom" } }
        var got = 0
        var have = 0
        var failed = 0
        for ((i, f) in plan.withIndex()) {
            if (STOP_ROMS.get() || PAUSE_ROMS.get()) {
                store.addLog("roms: stopped, $got downloaded")
                return sum.apply { gamesDown = got; stopped = true }
            }
            val dest = File(f[1])
            val size = f[2].toLongOrNull() ?: 0L
            if (dest.exists() && (size == 0L || dest.length() == size)) { have++; continue }
            if (size > 0 && (dest.parentFile ?: root).let { generateSequence(it) { p -> p.parentFile }.first { p -> p.exists() } }.usableSpace < size + 50L * 1024 * 1024) {
                failed++
                store.addLog("roms: not enough space for ${dest.name}")
                sum.noSpace = dest.nameWithoutExtension
                break
            }
            val part = File(dest.path + ".part")
            val watcher = Thread {
                while (!Thread.currentThread().isInterrupted) {
                    romsProgress(Progress("roms-download", i + 1, plan.size, dest.name, if (size > 0) part.length().toFloat() / size else 0f, size))
                    try { Thread.sleep(500) } catch (_: InterruptedException) { break }
                }
            }.apply { start() }
            try {
                api.download("/agent/rom?f=${f[3]}", emptyMap(), part, cancelled = { STOP_ROMS.get() || PAUSE_ROMS.get() })
                if (size > 0 && part.length() != size) error("size mismatch")
                part.renameTo(dest)
                got++
                EsDe.received(context, dest)
            } catch (e: Exception) {
                part.delete()
                failed++
                // A stop cuts the transfer: that is no error
                if (!STOP_ROMS.get() && !PAUSE_ROMS.get()) sum.error("download ${dest.name}", e)
            } finally {
                watcher.interrupt()
            }
        }
        val named = esNames(api, lines)
        if (got > 0 || named > 0) {
            val changed = got > 0 && runCatching { EsDe.write(context, api, root) }.getOrDefault(false)
            Notices.frontend(context, root, got, changed, named)
        }
        store.addLog("roms: $got downloaded, $have already here, $failed failed")
        if (STOP_ROMS.get()) sum.stopped = true
        return sum.apply { gamesDown = got }
    }

    /** Sends the roms the server asked for, one at a time; only when the user allows it */
    fun pulls(): Summary {
        if (!store.allowPull) return Summary()
        // One copy at a time; a transfer cut halfway stays open on the server and is sent again next time
        if (!PULLING.compareAndSet(false, true)) return Summary()
        try { return awake { pullsOnce() } } finally { PULLING.set(false); PULL_LIVE = null }
    }

    private fun pullsOnce(): Summary {
        val sum = Summary()
        val api = Api(store.server, store.token ?: error("Not linked"))
        val wanted = api.text("/agent/pulls").lines().mapNotNull { l -> l.split('\t').takeIf { it.size >= 3 && it[0] == "pull" } }
        var sent = 0
        for ((i, p) in wanted.withIndex()) {
            val file = File(p[2])
            val step = Progress("pulls", i + 1, wanted.size, file.name, fileBytes = file.length())
            PULL_LIVE = step
            report(step)
            // Gone from the device: the server closes the request instead of asking again
            if (!file.exists()) { runCatching { api.text("/agent/pull/${p[1]}", "POST", ByteArray(0), mapOf("X-Missing" to "1")) }; continue }
            val size = file.length().coerceAtLeast(1)
            runCatching {
                api.uploadFile("/agent/pull/${p[1]}", file) { n -> PULL_LIVE = step.copy(fileShare = n.toFloat() / size) }
            }.onSuccess { sent++ }.onFailure { sum.error("send ${file.name}", it) }
        }
        if (wanted.isNotEmpty()) store.addLog("sent to server: $sent of ${wanted.size}")
        return sum.apply { gamesSent = sent }
    }

    /** What the web app asked for since the last time: "sync" and/or "pull" */
    fun poll(): Set<String> = pollOrNull() ?: emptySet()

    /** The same, null when the server could not be reached */
    fun pollOrNull(): Set<String>? = runCatching { Api(store.server, store.token ?: return emptySet()).text("/agent/poll").lines().filter { it.isNotBlank() }.toSet() }.getOrNull()

    fun conflicts(): List<Conflict> = Api(store.server, store.token ?: error("Not linked")).text("/agent/conflicts").lines()
        .mapNotNull { l -> l.split('\t').takeIf { it.size >= 7 && it[0] == "conflict" }?.let { conflictOf(it) } }

    /** Older servers send only the ISO dates: shown as they come, the newer told by them */
    private fun conflictOf(f: List<String>): Conflict {
        val g = { i: Int -> f.getOrNull(i)?.takeIf { it != "-" }.orEmpty() }
        val newer = g(12).ifEmpty { if (f[4] >= f[5]) "device" else "server" }
        return Conflict(f[1].toInt(), f[2], f[3], g(8).ifEmpty { f[4].take(16).replace('T', ' ') }, g(9).ifEmpty { f[5].take(16).replace('T', ' ') }, f[6], g(10), g(11), newer)
    }

    fun lists(): Lists {
        val rows = Api(store.server, store.token ?: error("Not linked")).text("/agent/lists").lines().map { it.split('\t') }
        return Lists(
            prune = rows.any { it.size >= 2 && it[0] == "prune" && it[1] == "1" },
            lists = rows.filter { it.size >= 5 && it[0] == "list" }.map { DeviceList(it[1].toInt(), it[2] == "1", it[3].toIntOrNull() ?: 0, it[4], it.getOrElse(5) { "" }) },
        )
    }

    fun listsPreview(ids: List<Int>): ListsDrop {
        val rows = Api(store.server, store.token ?: error("Not linked")).text("/agent/lists/preview", "POST", ids.joinToString("\n").toByteArray(), mapOf("Content-Type" to "text/plain"))
            .lines().map { it.split('\t') }.filter { it.size >= 3 }.associate { it[0] to (it[1].toIntOrNull() to it[2].toLongOrNull()) }
        val del = rows["delete"]; val up = rows["upload"]
        return ListsDrop(del?.first ?: 0, up?.first ?: 0, (del?.second ?: 0L) + (up?.second ?: 0L))
    }

    /** Gives the device exactly these lists */
    fun listsSet(ids: List<Int>) {
        Api(store.server, store.token ?: error("Not linked")).text("/agent/lists", "POST", ids.joinToString("\n").toByteArray(), mapOf("Content-Type" to "text/plain"))
        store.addLog("lists: ${ids.size} on this device")
    }

    // ---------- browsing the server's games ----------

    /** Free and total bytes ("free total") where the roms go: the roms folder, or its nearest existing parent */
    fun space(): String? = runCatching { spaceOf(Api(store.server, store.token ?: error("Not linked"))) }.getOrNull()

    private fun spaceOf(api: Api): String? {
        val dir = api.text("/agent/roots").lines().firstOrNull { it.startsWith("roms\t") }?.substringAfter('\t')?.trim()?.ifEmpty { null }?.let(::File) ?: return null
        val near = generateSequence(dir) { it.parentFile }.firstOrNull { it.exists() } ?: return null
        return android.os.StatFs(near.path).let { "${it.availableBytes} ${it.totalBytes}" }
    }

    /** The answer's rows; outcomes come as text (the console clients run curl -f), "denied" among them */
    private fun browse(path: String, method: String = "GET", body: String? = null, space: String? = null): List<List<String>> {
        val headers = mapOf("Content-Type" to "text/plain") + listOfNotNull(space?.let { "X-Space" to it })
        val rows = Api(store.server, store.token ?: error("Not linked")).text(path, method, body?.toByteArray(), headers).lines().filter { it.isNotBlank() }
        if (rows.firstOrNull()?.trim() == "denied") throw BrowseDenied()
        return rows.map { it.split('\t') }
    }

    fun browseSystems(): List<BrowseSystem> = browse("/agent/browse/systems").filter { it.size >= 6 && it[0] == "system" }
        .map { BrowseSystem(it[1], it[2].toIntOrNull() ?: 0, it[3].toLongOrNull() ?: 0L, it[4].toIntOrNull() ?: 0, it[5], it.getOrNull(6)?.toLongOrNull() ?: 0L) }

    /** SYSTEM null: every system this device knows; Q under 2 characters lists by title; ALL also the games already here */
    fun browseGames(system: String?, q: String, offset: Int, limit: Int = 50, all: Boolean = false): BrowsePage {
        val query = listOfNotNull(system?.let { "system=${Api.enc(it)}" }, "q=${Api.enc(q)}", "offset=$offset", "limit=$limit", "show=new".takeIf { !all }).joinToString("&")
        val rows = browse("/agent/browse/games?$query")
        val total = rows.firstOrNull { it.size >= 2 && it[0] == "total" }?.get(1)?.toIntOrNull() ?: 0
        return BrowsePage(total, rows.filter { it.size >= 6 && it[0] == "game" }.map { BrowseGame(it[1], it[2].toLongOrNull() ?: 0L, it[3], it[4], it[5]) })
    }

    fun browseCheck(pick: BrowsePick): BrowseCheck = checkOf(browse("/agent/browse/check", "POST", pick.body(), space()))

    /** Puts the pick in the device's picks when it fits; refused here when the space could not be measured */
    fun browseAdd(pick: BrowsePick): BrowseCheck {
        val space = space() ?: return browseCheck(pick).copy(usable = null, fits = false, nospace = true)
        val check = checkOf(browse("/agent/browse/add", "POST", pick.body(), space))
        if (check.added != null) store.addLog("browse: ${check.added} games picked")
        return check
    }

    /** The lists the selection can go into, favourites first; empty when the account may not make lists */
    fun browseLists(): List<BrowseList> = browseListsOf(browse("/agent/browse/lists"))

    /** The pick saved as a new list NAME or into LIST; ASSIGN also gives it to the device, refused when space is unknown */
    fun browseList(pick: BrowsePick, name: String? = null, list: Int? = null, assign: Boolean = false): BrowseSaved {
        val space = space()
        if (assign && space == null) return BrowseSaved(browseCheck(pick).copy(usable = null, fits = false, nospace = true), refused = "nospace")
        val body = pick.body() + listOfNotNull(name?.let { "name\t${it.replace('\t', ' ').replace('\n', ' ')}" }, list?.let { "list\t$it" }, "assign\t1".takeIf { assign })
            .joinToString("") { "$it\n" }
        val saved = savedOf(browse("/agent/browse/list", "POST", body, space))
        if (saved.refused == null) store.addLog("browse: ${saved.games} games saved to list ${saved.name}")
        return saved
    }

    /** A browse download: the picks, then an inventory pass so they count as here and their collection is right */
    fun browseGet(): Summary {
        val sum = roms()
        runCatching { sync() }.onSuccess { sum += it }.onFailure { sum.error("sync", it) }
        if (sum.gamesDown > 0) sum.gamesShow = Notices.shownBy(context, root)
        return sum.also { keep(it) }
    }

    fun resolve(id: Int, keep: String): Summary {
        Api(store.server, store.token ?: error("Not linked")).form("/agent/conflicts/$id", mapOf("keep" to keep))
        store.addLog("conflict $id: kept $keep")
        return sync().also { s -> s.conflicts = runCatching { conflicts().size }.getOrDefault(0); keep(s) }
    }

    /**
     * "Sync now", in numbered steps: saves, emulator settings, roms in no list (when that is on), the lists' roms
     * (ROMS: only when asked for on screen; background passes never download roms), then the roms the server asked
     * for (last, so the ones a deletion has to send first go in the same pass)
     */
    fun all(roms: Boolean = false): Summary {
        val pullsLikely = store.allowPull && (store.pruneRoms || runCatching {
            Api(store.server, store.token ?: error("Not linked")).text("/agent/pulls").lines().any { it.startsWith("pull\t") }
        }.getOrDefault(false))
        val stages = listOfNotNull("saves", "config", "prune".takeIf { store.pruneRoms }, "roms".takeIf { roms }, "pulls".takeIf { pullsLikely })
        fun enter(name: String) {
            stage = Progress(name, step = stages.indexOf(name) + 1, steps = stages.size, stage = name)
            report(Progress("connecting"))
        }
        val sum = Summary()
        try {
            enter("saves")
            sum += sync()
            enter("config")
            report(Progress("config"))
            runCatching { ConfigEngine(context, store).run() }.onFailure { sum.error("settings", it) }
            if ("prune" in stages) {
                enter("prune")
                runCatching { prune() }.onSuccess { sum += it }.onFailure { sum.error("delete games in no list", it) }
            }
            if (roms) {
                enter("roms")
                sum += roms()
            }
            if (store.allowPull) {
                if ("pulls" in stages) enter("pulls") else stage = null
                runCatching { pulls() }.onSuccess { sum += it }.onFailure { sum.error("send games", it) }
            }
        } finally {
            stage = null
        }
        sum.conflicts = runCatching { conflicts().size }.getOrDefault(0)
        return sum.also { keep(it) }
    }

    /** Folders the save watcher observes (every subfolder of the save roots) and the save extensions */
    fun watchTargets(): Pair<List<File>, List<String>> {
        val roots = Api(store.server, store.token ?: error("Not linked")).text("/agent/roots").lines().mapNotNull { l -> l.split('\t', limit = 2).takeIf { it.size == 2 } }
        val exts = roots.firstOrNull { it[0] == "exts" }?.get(1)?.split(' ')?.filter { it.isNotBlank() }.orEmpty()
        val dirs = roots.filter { it[0] == "saves" }.map { File(it[1]) }
            .flatMap { d -> d.walkTopDown().onEnter { !it.name.startsWith(".") }.filter { it.isDirectory }.toList() }.distinct()
        return dirs to exts
    }

    /** Folders whose every file is part of a save (3DS save folders): each folder of Azahar's, to its deepest */
    fun folderSaveTargets(): List<File> =
        CtrSaves.titleDirs(root).filter { it.isDirectory }.flatMap { d -> d.walkTopDown().filter { it.isDirectory }.toList() }

    fun isSaveFile(name: String, exts: List<String>): Boolean = !name.startsWith(".") && isSave(name, exts)

    private fun isSave(name: String, exts: List<String>): Boolean {
        val n = name.lowercase()
        return exts.any { e -> n.endsWith(e) || Regex(Regex.escape(e) + "(\\d|\\.auto)$").containsMatchIn(n) }
    }

    private fun isRom(name: String, exts: List<String>): Boolean {
        val n = name.lowercase()
        if (NOT_ROMS.any { n.endsWith(it) } || n.contains(".state")) return false
        return !isSave(n, exts)
    }

    private fun headerSize(f: File): Int {
        val n = f.name.lowercase()
        return when {
            n.endsWith(".nes") || n.endsWith(".fds") -> 16
            n.endsWith(".lnx") -> 64
            n.endsWith(".a78") -> 128
            listOf(".smc", ".sfc", ".swc", ".fig").any { n.endsWith(it) } && f.length() % 1024 == 512L -> 512
            else -> 0
        }
    }

    private fun sha1(f: File, skip: Int): String {
        val key = if (skip > 0) "${f.path}#$skip" else f.path
        cache[key]?.let { (size, mtime, hash) -> if (size == f.length() && mtime == f.lastModified()) return hash }
        val md = MessageDigest.getInstance("SHA-1")
        f.inputStream().buffered().use { input ->
            input.skip(skip.toLong())
            val buf = ByteArray(1 shl 16)
            while (true) {
                val n = input.read(buf)
                if (n < 0) break
                md.update(buf, 0, n)
            }
        }
        val hash = md.digest().joinToString("") { "%02x".format(it) }
        cache[key] = Triple(f.length(), f.lastModified(), hash)
        return hash
    }

    private fun loadCache() {
        cache.clear()
        if (!cacheFile.exists()) return
        cacheFile.forEachLine { line ->
            val p = line.split('\t')
            if (p.size == 4) cache[p[0]] = Triple(p[1].toLong(), p[2].toLong(), p[3])
        }
    }

    private fun saveCache() {
        cacheFile.writeText(cache.entries.joinToString("") { (k, v) -> "$k\t${v.first}\t${v.second}\t${v.third}\n" })
    }

    /** One pass at a time, the device kept awake while it runs */
    private inline fun <T> locked(block: () -> T): T = awake { synchronized(LOCK, block) }

    /**
     * Keeps the device from sleeping while work runs (a handheld suspends when its screen goes off, and a sync of
     * thousands of roms takes a while): one wake lock for all the passes under way, released when the last ends
     */
    private inline fun <T> awake(block: () -> T): T {
        synchronized(WAKE) {
            if (wakeHolders++ == 0) wakeLock = (context.getSystemService(Context.POWER_SERVICE) as PowerManager)
                .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "rommancer:sync").apply { acquire(3 * 60 * 60 * 1000L) }
        }
        try {
            return block()
        } finally {
            synchronized(WAKE) { if (--wakeHolders == 0) wakeLock?.let { if (it.isHeld) it.release() }.also { wakeLock = null } }
        }
    }

    companion object {
        internal fun checkOf(rows: List<List<String>>): BrowseCheck {
            fun row(key: String) = rows.firstOrNull { it[0] == key }
            fun num(r: List<String>?, i: Int) = r?.getOrNull(i)?.toLongOrNull() ?: 0L
            val need = row("need")
            val space = row("space")
            val usable = space?.getOrNull(1)?.toLongOrNull()
            val added = row("added")
            return BrowseCheck(
                needBytes = num(need, 1), needGames = num(need, 2).toInt(), have = num(row("have"), 1).toInt(), pending = num(row("pending"), 1),
                usable = usable, free = num(space, 2), kept = num(space, 3), fits = row("fits")?.getOrNull(1) == "1" && usable != null,
                nospace = row("nospace") != null, added = added?.getOrNull(1)?.toIntOrNull(), listName = row("listname")?.getOrNull(1)?.ifBlank { null },
            )
        }

        internal fun browseListsOf(rows: List<List<String>>): List<BrowseList> =
            rows.filter { it.size >= 4 && it[0] == "list" }.mapNotNull { r -> r[1].toIntOrNull()?.let { BrowseList(it, r[2].toIntOrNull() ?: 0, r[3]) } }

        /** The answer to browse/list: the check's lines, then the list row or why nothing was saved */
        internal fun savedOf(rows: List<List<String>>): BrowseSaved {
            val check = checkOf(rows)
            val list = rows.firstOrNull { it.size >= 6 && it[0] == "list" }
            if (list == null) {
                val why = rows.lastOrNull()?.firstOrNull()?.trim()?.takeIf { it in setOf("nospace", "nolist", "nolists", "empty") } ?: "nolist"
                return BrowseSaved(check.copy(nospace = why == "nospace"), refused = why)
            }
            return BrowseSaved(
                check, id = list[1].toIntOrNull() ?: 0, added = list[2].toIntOrNull() ?: 0, games = list[3].toIntOrNull() ?: 0,
                onDevice = list[4] == "1", name = list.drop(5).joinToString("\t"),
            )
        }

        fun <T> journeyLocked(block: () -> T): T = synchronized(LOCK, block)
        private val WAKE = Any()
        private var wakeHolders = 0
        private var wakeLock: PowerManager.WakeLock? = null
        const val HASH_MAX = 64L * 1024 * 1024
        const val THUMB_MAX = 4L * 1024 * 1024
        private val LOCK = Any()
        private val PULLING = java.util.concurrent.atomic.AtomicBoolean(false)
        private val STOP_ROMS = java.util.concurrent.atomic.AtomicBoolean(false)
        private val ROMS = Any()
        /** Set by the save watcher while a game runs and its own download is under way */
        internal val PAUSE_ROMS = java.util.concurrent.atomic.AtomicBoolean(false)

        private val HOLD = setOf("get", "aside", "cget")

        /**
         * A standalone emulator's memory card folder: PS2 cards hold every game's saves whatever their name; DuckStation's
         * are named after the game's title (its default) unless shared or kept by serial, which the server knows by name
         */
        private class CardDir(val dir: String, val exts: List<String>, val emulator: String? = null, val layout: String = "card-title")

        private val CARDS = listOf(
            // AetherSX2 (NetherSX2 is the same app) and ARMSX2
            CardDir("Android/data/xyz.aethersx2.android/files/memcards", listOf(".ps2")),
            CardDir("Android/data/com.armsx2/files/memcards", listOf(".ps2")),
            // DuckStation, in its app folder or the shared-storage one older versions used
            CardDir("Android/data/com.github.stenzek.duckstation/files/memcards", listOf(".mcd", ".mcr"), "duckstation"),
            CardDir("duckstation/memcards", listOf(".mcd", ".mcr"), "duckstation"),
        )

        private val RETROARCH = listOf("com.retroarch", "com.retroarch.aarch64", "com.retroarch.ra32")

        /** The last pass left saves to fetch until the game in front closes */
        @Volatile var HELD = false
            private set

        /** The rom download under way, whoever started it; null when there is none */
        @Volatile var LIVE: Progress? = null
            private set

        /** The copy the server asked for, whoever started it; null when there is none */
        @Volatile var PULL_LIVE: Progress? = null
            private set

        /** Stops the rom download under way (the transfer is cut); background passes skip roms until asked on screen */
        fun stopRoms(store: Store) {
            store.romsStopped = true
            store.romsWanted = 0
            STOP_ROMS.set(true)
        }
        private val NOT_ROMS = listOf(".png", ".jpg", ".jpeg", ".mp4", ".xml", ".txt", ".json", ".cfg", ".db", ".ini", ".pdf", ".srm", ".sav", ".mcd", ".mcr", ".dsv", ".cht", ".log", ".sh", ".lpl", ".part", ".rommancer-tmp", ".rommancer-bak")
    }
}
