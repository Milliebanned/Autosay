/*
 * AutoCaptions.jsx - auto-generate captions from a layer's audio in After Effects.
 *
 * Select an audio/video layer in a comp, hit Generate. The layer's source file is
 * transcribed locally with faster-whisper (transcribe.py) and turned into styled
 * text layers timed to the speech.
 *
 * The transcriber runs as a background process and the panel polls its progress with
 * app.scheduleTask, so After Effects stays responsive and you can cancel at any time.
 *
 * Requires: Settings > Scripting & Expressions > "Allow Scripts to Write Files and Access Network".
 */
(function AutoCaptions(thisObj) {
    var SETTINGS = "AutoCaptions";
    var HOME = Folder("~").fsName;
    var DEFAULTS = {
        appDir: HOME + "/Library/Application Support/AutoCaptions",
        model: "small",
        language: "auto",
        maxChars: "32",
        maxWords: "8",
        mode: "0",
        fontSize: "80",
        font: "",
        posY: "85",
        uppercase: "false",
        stroke: "true"
    };
    var MODELS = ["tiny", "base", "small", "medium", "large-v3"];
    var MODEL_SIZES = { "tiny": "75 MB", "base": "145 MB", "small": "480 MB", "medium": "1.5 GB", "large-v3": "3.1 GB" };
    var MODES = ["One layer per caption", "Single layer (keyframed)"];
    var POLL_MS = 500;

    // Is this model already in the Hugging Face cache? An uncached one downloads on first use.
    function modelIsCached(name) {
        var hub = HOME + "/.cache/huggingface/hub/models--Systran--faster-whisper-" + name;
        return Folder(hub).exists;
    }

    function modelLabel(name) {
        return name + (modelIsCached(name) ? " (ready)" : " (downloads " + MODEL_SIZES[name] + ")");
    }

    // ---------- settings ----------
    function getSetting(key) {
        return app.settings.haveSetting(SETTINGS, key) ? app.settings.getSetting(SETTINGS, key) : DEFAULTS[key];
    }
    function setSetting(key, val) { app.settings.saveSetting(SETTINGS, key, String(val)); }

    // ---------- helpers ----------
    function q(path) { return "'" + String(path).replace(/'/g, "'\\''") + "'"; }

    function readFile(path) {
        var f = File(path);
        if (!f.exists) return null;
        f.encoding = "UTF-8";
        f.open("r");
        var s = f.read();
        f.close();
        return s;
    }

    function parseJSON(str) {
        if (typeof JSON !== "undefined" && JSON.parse) return JSON.parse(str);
        return eval("(" + str + ")"); // file is produced by our own transcribe.py
    }

    function getTargetLayer() {
        var comp = app.project.activeItem;
        if (!(comp instanceof CompItem)) throw new Error("Open a composition first, then click in its timeline.");
        if (comp.selectedLayers.length !== 1) throw new Error("Select exactly one audio or video layer.");
        var layer = comp.selectedLayers[0];
        if (!(layer instanceof AVLayer) || !layer.source || !(layer.source.mainSource instanceof FileSource) || !layer.source.file)
            throw new Error("The selected layer must be footage with a source file (audio or video).");
        if (!layer.source.file.exists) throw new Error("The layer's source file is missing:\n" + layer.source.file.fsName);
        if (!layer.hasAudio) throw new Error("The selected layer has no audio.");
        return { comp: comp, layer: layer };
    }

    // Map a time in the source file to comp time, honoring layer start + time stretch.
    function srcToComp(layer, t) { return layer.startTime + t * (layer.stretch / 100); }
    function compToSrc(layer, t) { return (t - layer.startTime) * (100 / layer.stretch); }

    // ---------- building captions ----------
    function styleDoc(td, opts) {
        td.fontSize = opts.fontSize;
        if (opts.font) {
            try { td.font = opts.font; } catch (e) {} // an unknown font name must not kill the run
        }
        td.fillColor = [1, 1, 1];
        td.applyFill = true;
        td.applyStroke = opts.stroke;
        if (opts.stroke) {
            td.strokeColor = [0, 0, 0];
            td.strokeWidth = Math.max(2, Math.round(opts.fontSize / 12));
            td.strokeOverFill = false;
        }
        td.justification = ParagraphJustification.CENTER_JUSTIFY;
        return td;
    }

    function captionText(c, opts) { return opts.uppercase ? c.text.toUpperCase() : c.text; }

    function styleLayer(tl, text, opts, comp) {
        var prop = tl.property("Source Text");
        var td = prop.value;
        td.text = text;
        prop.setValue(styleDoc(td, opts));
        tl.property("Position").setValue([comp.width / 2, comp.height * opts.posY / 100]);
    }

    // Close tiny gaps so captions don't flicker between phrases.
    function timedCaptions(captions, layer, comp) {
        var list = [], frame = comp.frameDuration;
        for (var i = 0; i < captions.length; i++) {
            var s = srcToComp(layer, captions[i].start), e = srcToComp(layer, captions[i].end);
            if (e < s) { var t = s; s = e; e = t; }
            s = Math.max(s, layer.inPoint);
            e = Math.min(e, layer.outPoint);
            if (e - s < frame) continue;
            list.push({ start: s, end: e, c: captions[i] });
        }
        for (var j = 0; j < list.length - 1; j++) {
            if (list[j + 1].start - list[j].end < 0.5) list[j].end = list[j + 1].start;
            if (list[j].end - list[j].start < 0.4) list[j].end = Math.min(list[j].start + 0.4, list[j + 1].start);
        }
        return list;
    }

    function buildLayers(target, data, opts) {
        var comp = target.comp, layer = target.layer;
        var list = timedCaptions(data.captions, layer, comp);
        if (!list.length) throw new Error("No speech found in the selected layer's range.");

        app.beginUndoGroup("Auto Captions");
        try {
            if (opts.mode === 0) {
                for (var i = list.length - 1; i >= 0; i--) { // reverse so CAP 001 ends up on top
                    var item = list[i];
                    var text = captionText(item.c, opts);
                    var tl = comp.layers.addText(text);
                    styleLayer(tl, text, opts, comp);
                    tl.name = "CAP " + ("00" + (i + 1)).slice(-3) + " - " + text.slice(0, 24);
                    tl.inPoint = item.start;
                    tl.outPoint = item.end;
                }
            } else {
                var tl2 = comp.layers.addText("Captions");
                tl2.name = "Captions";
                styleLayer(tl2, " ", opts, comp);
                var prop = tl2.property("Source Text");
                var times = [], docs = [];
                var key = function (t, str) { var d = prop.value; d.text = str; times.push(t); docs.push(d); };
                if (list[0].start > layer.inPoint) key(layer.inPoint, " ");
                for (var k = 0; k < list.length; k++) {
                    key(list[k].start, captionText(list[k].c, opts));
                    if (k === list.length - 1 || list[k + 1].start > list[k].end + 0.001) key(list[k].end, " ");
                }
                prop.setValuesAtTimes(times, docs); // one call instead of one per keyframe
                tl2.inPoint = layer.inPoint;
                tl2.outPoint = layer.outPoint;
            }
        } finally {
            app.endUndoGroup();
        }
        return list.length;
    }

    // ---------- UI ----------
    function buildUI(thisObj) {
        var win = (thisObj instanceof Panel) ? thisObj : new Window("palette", "Auto Captions", undefined, { resizeable: true });
        win.orientation = "column";
        win.alignChildren = ["fill", "top"];
        win.spacing = 6;
        win.margins = 10;

        function row(parent, label, w) {
            var g = parent.add("group");
            g.alignChildren = ["left", "center"];
            var st = g.add("statictext", undefined, label);
            st.preferredSize.width = w || 90;
            return g;
        }

        var p1 = win.add("panel", undefined, "Transcription");
        p1.alignChildren = ["fill", "top"];
        var gModel = row(p1, "Model:");
        var modelLabels = [];
        for (var mi = 0; mi < MODELS.length; mi++) modelLabels.push(modelLabel(MODELS[mi]));
        var ddModel = gModel.add("dropdownlist", undefined, modelLabels);
        ddModel.selection = Math.max(0, indexOf(MODELS, getSetting("model")));
        ddModel.helpTip = "tiny/base = fastest, small = good balance, medium/large-v3 = most accurate.\n" +
            "'ready' means it's already downloaded; the others download once on first use.";
        var gLang = row(p1, "Language:");
        var etLang = gLang.add("edittext", undefined, getSetting("language"));
        etLang.characters = 8;
        etLang.helpTip = "'auto' to detect, or a code like en, es, fr, de, hi, ar, ja";

        var p2 = win.add("panel", undefined, "Captions");
        p2.alignChildren = ["fill", "top"];
        var gMode = row(p2, "Output:");
        var ddMode = gMode.add("dropdownlist", undefined, MODES);
        ddMode.selection = parseInt(getSetting("mode"), 10) || 0;
        var gChars = row(p2, "Max chars:");
        var etChars = gChars.add("edittext", undefined, getSetting("maxChars"));
        etChars.characters = 4;
        gChars.add("statictext", undefined, "Max words:");
        var etWords = gChars.add("edittext", undefined, getSetting("maxWords"));
        etWords.characters = 4;
        etWords.helpTip = "Set to 1 for one-word-at-a-time (TikTok/Reels style)";

        var p3 = win.add("panel", undefined, "Style");
        p3.alignChildren = ["fill", "top"];
        var gSize = row(p3, "Font size:");
        var etSize = gSize.add("edittext", undefined, getSetting("fontSize"));
        etSize.characters = 4;
        gSize.add("statictext", undefined, "Y pos %:");
        var etY = gSize.add("edittext", undefined, getSetting("posY"));
        etY.characters = 4;
        var gFont = row(p3, "Font (PS name):");
        var etFont = gFont.add("edittext", undefined, getSetting("font"));
        etFont.characters = 16;
        etFont.helpTip = "PostScript name, e.g. Montserrat-Bold. Leave empty for AE's default.";
        var gChk = p3.add("group");
        var cbUpper = gChk.add("checkbox", undefined, "UPPERCASE");
        cbUpper.value = getSetting("uppercase") === "true";
        var cbStroke = gChk.add("checkbox", undefined, "Black outline");
        cbStroke.value = getSetting("stroke") === "true";

        var gBtns = win.add("group");
        gBtns.alignChildren = ["fill", "center"];
        var btnGo = gBtns.add("button", undefined, "Generate Captions");
        var btnCancel = gBtns.add("button", undefined, "Cancel");
        btnCancel.enabled = false;
        var btnRebuild = gBtns.add("button", undefined, "Rebuild");
        btnRebuild.helpTip = "Re-create captions from the last transcript using the current style (no re-transcribing)";

        var status = win.add("statictext", undefined, "Select an audio/video layer, then Generate.", { multiline: true });
        status.preferredSize.height = 44;
        var btnLog = win.add("button", undefined, "Show last run's log");

        function setStatus(msg) { status.text = msg; try { win.update(); } catch (e) {} }

        function collect() {
            var o = {
                appDir: getSetting("appDir"),
                model: ddModel.selection ? MODELS[ddModel.selection.index] : "small", // label text has a suffix
                language: (etLang.text || "auto").replace(/[^a-zA-Z-]/g, "") || "auto",
                maxChars: Math.max(4, parseInt(etChars.text, 10) || 32),
                maxWords: Math.max(1, parseInt(etWords.text, 10) || 8),
                mode: ddMode.selection ? ddMode.selection.index : 0,
                fontSize: Math.max(4, parseFloat(etSize.text) || 80),
                posY: Math.min(100, Math.max(0, parseFloat(etY.text) || 85)),
                font: etFont.text.replace(/^\s+|\s+$/g, ""),
                uppercase: cbUpper.value,
                stroke: cbStroke.value
            };
            for (var k in o) if (k !== "appDir") setSetting(k, o[k]);
            return o;
        }

        // ---------- the job: launch detached, then poll ----------
        var job = null;

        function busy(on) {
            btnGo.enabled = btnRebuild.enabled = !on;
            btnCancel.enabled = on;
        }

        function stopPolling() {
            if (job && job.taskId !== null) {
                try { app.cancelTask(job.taskId); } catch (e) {}
                job.taskId = null;
            }
        }

        function finish(msg) {
            stopPolling();
            busy(false);
            job = null;
            setStatus(msg);
        }

        function launch(target, opts) {
            var py = opts.appDir + "/venv/bin/python";
            var script = opts.appDir + "/transcribe.py";
            if (!File(py).exists) throw new Error("Python environment not found at:\n" + py + "\n\nRun install.sh from the Autosay folder.");
            if (!File(script).exists) throw new Error("transcribe.py not found at:\n" + script + "\n\nRun install.sh from the Autosay folder.");

            var a = compToSrc(target.layer, target.layer.inPoint), b = compToSrc(target.layer, target.layer.outPoint);
            var srcIn = Math.max(0, Math.min(a, b)), srcOut = Math.max(a, b);
            if (srcOut - srcIn < 0.2) throw new Error("That layer's visible range is too short to transcribe.");

            if (!modelIsCached(opts.model) && !confirm("The '" + opts.model + "' model isn't downloaded yet (" +
                    MODEL_SIZES[opts.model] + ").\n\nIt will download once before transcribing, which needs an " +
                    "internet connection and can take several minutes.\n\nContinue?")) {
                setStatus("Cancelled - pick a model marked \"ready\" to start right away.");
                return;
            }

            // Keep run files in a findable folder, not a temp dir that gets swept away.
            var dir = new Folder(opts.appDir + "/runs");
            if (!dir.exists) dir.create();
            var stamp = new Date().getTime();
            var out = dir.fsName + "/run_" + stamp + ".json";
            var log = dir.fsName + "/run_" + stamp + ".log";

            var inner = q(py) + " " + q(script) + " " + q(target.layer.source.file.fsName) + " " + q(out) +
                " --model " + opts.model +
                " --language " + opts.language +
                " --max-chars " + opts.maxChars +
                " --max-words " + opts.maxWords +
                " --start " + srcIn.toFixed(3) +
                " --end " + srcOut.toFixed(3);
            // Detach so callSystem returns at once and AE keeps running.
            var cmd = "nohup " + inner + " > " + q(log) + " 2>&1 & echo $!";

            var pid = String(system.callSystem("/bin/sh -c " + q(cmd))).replace(/[^0-9]/g, "");
            job = {
                out: out, log: log, status: out + ".status", pid: pid,
                target: target, opts: opts, taskId: null,
                started: new Date().getTime(), lastMsg: ""
            };
            setSetting("lastLog", log);
            busy(true);
            setStatus("Starting the transcriber...");

            // app.scheduleTask keeps AE interactive while we wait.
            job.taskId = app.scheduleTask(POLL_MS, true,
                'if (typeof AutoCaptions_poll === "function") AutoCaptions_poll();');
        }

        // Called repeatedly by scheduleTask; must never throw or AE keeps firing it.
        $.global.AutoCaptions_poll = function () {
            if (!job) return;
            try {
                var elapsed = Math.round((new Date().getTime() - job.started) / 1000);
                var st = readFile(job.status);

                if (st) {
                    var s = parseJSON(st);
                    if (s.stage === "done") {
                        var raw = readFile(job.out);
                        var data = parseJSON(raw);
                        var n = buildLayers(job.target, data, job.opts);
                        setSetting("lastJson", job.out);
                        finish("Done: " + n + " captions (" + data.language + "). SRT saved next to the transcript.");
                        return;
                    }
                    if (s.stage === "error") {
                        finish("Failed: " + s.message);
                        alert("Auto Captions\n\n" + s.message + "\n\nSee \"Show last run's log\" for details.");
                        return;
                    }
                    if (s.message !== job.lastMsg) { job.lastMsg = s.message; }
                    setStatus(s.message + "  (" + elapsed + "s)");
                    return;
                }

                // No status file yet: either still starting, or it died before writing one.
                if (elapsed > 20) {
                    var logTail = (readFile(job.log) || "").slice(-600);
                    finish("The transcriber didn't start.");
                    alert("Auto Captions\n\nThe transcriber didn't start within 20 seconds.\n\n" +
                        (logTail || "Its log is empty. Check that Settings > Scripting & Expressions >\n" +
                            "\"Allow Scripts to Write Files and Access Network\" is enabled."));
                    return;
                }
                setStatus("Starting the transcriber...  (" + elapsed + "s)");
            } catch (e) {
                finish("Error while polling: " + e.message);
            }
        };

        function run(reuse) {
            try {
                var opts = collect();
                var target = getTargetLayer();
                if (reuse) {
                    var raw = app.settings.haveSetting(SETTINGS, "lastJson") && readFile(getSetting("lastJson"));
                    if (!raw) throw new Error("No previous transcript to rebuild from. Use Generate first.");
                    var data = parseJSON(raw);
                    var n = buildLayers(target, data, opts);
                    setStatus("Rebuilt " + n + " captions with the current style.");
                } else {
                    launch(target, opts);
                }
            } catch (e) {
                busy(false);
                setStatus("Error: " + e.message.split("\n")[0]);
                alert("Auto Captions\n\n" + e.message);
            }
        }

        btnGo.onClick = function () { run(false); };
        btnRebuild.onClick = function () { run(true); };

        btnCancel.onClick = function () {
            if (job && job.pid) {
                try { system.callSystem("/bin/sh -c " + q("kill " + job.pid)); } catch (e) {}
            }
            finish("Cancelled.");
        };

        btnLog.onClick = function () {
            var path = app.settings.haveSetting(SETTINGS, "lastLog") && getSetting("lastLog");
            var text = path && readFile(path);
            if (!text) { alert("No log yet - run Generate first."); return; }
            var w = new Window("dialog", "Auto Captions log");
            w.orientation = "column";
            var et = w.add("edittext", undefined, text, { multiline: true, readonly: true, scrollable: true });
            et.preferredSize = [640, 360];
            w.add("button", undefined, "Close");
            w.show();
        };

        win.onClose = function () { stopPolling(); };
        win.onResizing = win.onResize = function () { this.layout.resize(); };
        win.layout.layout(true);
        return win;
    }

    function indexOf(arr, v) { for (var i = 0; i < arr.length; i++) if (arr[i] === v) return i; return -1; }

    var ui = buildUI(thisObj);
    if (ui instanceof Window) { ui.center(); ui.show(); }
})(this);
