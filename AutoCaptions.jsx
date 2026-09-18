/*
 * AutoCaptions.jsx - auto-generate captions from a layer's audio in After Effects.
 *
 * Select an audio/video layer in a comp, hit Generate. The layer's source file is
 * transcribed locally with faster-whisper (transcribe.py) and turned into styled
 * text layers timed to the speech.
 *
 * Requires: Preferences > Scripting & Expressions > "Allow Scripts to Write Files and Access Network".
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
    var MODES = ["One layer per caption", "Single layer (keyframed)"];

    // ---------- settings ----------
    function getSetting(key) {
        return app.settings.haveSetting(SETTINGS, key) ? app.settings.getSetting(SETTINGS, key) : DEFAULTS[key];
    }
    function setSetting(key, val) { app.settings.saveSetting(SETTINGS, key, String(val)); }

    // ---------- helpers ----------
    function q(path) { return '"' + String(path).replace(/(["\\$`])/g, "\\$1") + '"'; }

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
        if (!(comp instanceof CompItem)) throw new Error("Open a composition first.");
        if (comp.selectedLayers.length !== 1) throw new Error("Select exactly one audio or video layer.");
        var layer = comp.selectedLayers[0];
        if (!(layer instanceof AVLayer) || !layer.source || !(layer.source.mainSource instanceof FileSource) || !layer.source.file)
            throw new Error("The selected layer must be footage with a source file (audio or video).");
        if (!layer.hasAudio) throw new Error("The selected layer has no audio.");
        return { comp: comp, layer: layer };
    }

    // Map a time in the source file to comp time, honoring layer start + time stretch.
    function srcToComp(layer, t) { return layer.startTime + t * (layer.stretch / 100); }
    function compToSrc(layer, t) { return (t - layer.startTime) * (100 / layer.stretch); }

    // ---------- transcription ----------
    function transcribe(layer, opts, setStatus) {
        var appDir = opts.appDir;
        var py = appDir + "/venv/bin/python";
        var script = appDir + "/transcribe.py";
        if (!File(py).exists) throw new Error("Python venv not found at:\n" + py);
        if (!File(script).exists) throw new Error("transcribe.py not found at:\n" + script);

        var a = compToSrc(layer, layer.inPoint), b = compToSrc(layer, layer.outPoint);
        var srcIn = Math.max(0, Math.min(a, b)), srcOut = Math.max(a, b);

        var out = Folder.temp.fsName + "/autocaptions_" + new Date().getTime() + ".json";
        var log = out.replace(/\.json$/, ".log");
        var cmd = q(py) + " " + q(script) + " " + q(layer.source.file.fsName) + " " + q(out) +
            " --model " + opts.model +
            " --language " + opts.language +
            " --max-chars " + opts.maxChars +
            " --max-words " + opts.maxWords +
            " --start " + srcIn.toFixed(3) +
            " --end " + srcOut.toFixed(3) +
            " > " + q(log) + " 2>&1";

        setStatus("Transcribing with '" + opts.model + "'... AE will be busy until it finishes.");
        try {
            system.callSystem("/bin/sh -c " + q(cmd));
        } catch (e) {
            throw new Error("Couldn't run the transcriber. Make sure Preferences > Scripting & Expressions >\n" +
                "\"Allow Scripts to Write Files and Access Network\" is enabled.\n\n" + e.message);
        }

        var raw = readFile(out);
        if (!raw) throw new Error("Transcription produced no output.\n\n" + (readFile(log) || "").slice(-800));
        var data = parseJSON(raw);
        if (!data.ok) throw new Error("Transcription failed:\n" + data.error);
        setSetting("lastJson", out);
        return data;
    }

    // ---------- building captions ----------
    function styleDoc(td, opts, comp) {
        td.fontSize = opts.fontSize;
        if (opts.font) td.font = opts.font;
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
        prop.setValue(styleDoc(td, opts, comp));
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
        var ddModel = gModel.add("dropdownlist", undefined, MODELS);
        ddModel.selection = Math.max(0, indexOf(MODELS, getSetting("model")));
        ddModel.helpTip = "tiny/base = fastest, small = good balance, medium/large-v3 = most accurate (slower, larger download)";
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
        var btnRebuild = gBtns.add("button", undefined, "Rebuild");
        btnRebuild.helpTip = "Re-create captions from the last transcript using the current style (no re-transcribing)";

        var status = win.add("statictext", undefined, "Select an audio/video layer, then Generate.", { multiline: true });
        status.preferredSize.height = 34;

        function setStatus(msg) { status.text = msg; try { win.update(); } catch (e) {} }

        function collect() {
            var o = {
                appDir: getSetting("appDir"),
                model: ddModel.selection ? ddModel.selection.text : "small",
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

        function run(reuse) {
            try {
                var opts = collect();
                var target = getTargetLayer();
                var data;
                if (reuse) {
                    var raw = app.settings.haveSetting(SETTINGS, "lastJson") && readFile(getSetting("lastJson"));
                    if (!raw) throw new Error("No previous transcript. Use Generate first.");
                    data = parseJSON(raw);
                } else {
                    btnGo.enabled = btnRebuild.enabled = false;
                    data = transcribe(target.layer, opts, setStatus);
                }
                var n = buildLayers(target, data, opts);
                setStatus("Done: " + n + " captions (" + data.language + "). SRT saved next to the transcript.");
            } catch (e) {
                setStatus("Error: " + e.message.split("\n")[0]);
                alert("Auto Captions\n\n" + e.message);
            } finally {
                btnGo.enabled = btnRebuild.enabled = true;
            }
        }

        btnGo.onClick = function () { run(false); };
        btnRebuild.onClick = function () { run(true); };

        win.onResizing = win.onResize = function () { this.layout.resize(); };
        win.layout.layout(true);
        return win;
    }

    function indexOf(arr, v) { for (var i = 0; i < arr.length; i++) if (arr[i] === v) return i; return -1; }

    var ui = buildUI(thisObj);
    if (ui instanceof Window) { ui.center(); ui.show(); }
})(this);
