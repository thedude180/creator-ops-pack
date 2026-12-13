/* Free APK 16 KB native-library checker — core logic.
 * AI-built and AI-maintained under Erich Temaat's direction; the checks are
 * deterministic code. Runs entirely on the visitor's machine: this file makes
 * no network calls, stores nothing, and never uploads the APK.
 *
 * Scope (deliberately narrow, and the page says so): the 16 KB page-size
 * state of 64-bit native libraries in ONE APK file — ELF LOAD alignment,
 * Google's GNU_RELRO rule, and stored-entry zip alignment. The ELF/RELRO
 * logic is a port of the tested paid Self-Check tool
 * (play16kb-selfcheck/play16kb_check.py); tests cross-check the two.
 * It does NOT read targetSdk, the manifest, permissions, signing, or
 * runtime behaviour, so it never issues a "Play compliant" verdict.
 *
 * Accuracy posture: a hard FAIL is issued only for a definite ELF LOAD or
 * RELRO violation in a parseable 64-bit library. Anything we cannot parse,
 * cannot see (splits, .so outside lib/<abi>/), or cannot decide without the
 * manifest (stored-entry alignment) is reported as NOT CLEAN / needs check,
 * never as a fail and never as a pass.
 */
(function (global) {
  "use strict";
  var PAGE = 16384;
  var ELF_READ_CAP = 2 * 1024 * 1024; // program headers live at the front

  function u16(dv, o) { return dv.getUint16(o, true); }
  function u32(dv, o) { return dv.getUint32(o, true); }
  function u64(dv, o) {
    var v = dv.getBigUint64(o, true);
    return v > BigInt(Number.MAX_SAFE_INTEGER) ? null : Number(v);
  }
  function view(bytes) { return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength); }

  /* ---------- ZIP central directory (incl. ZIP64) ---------- */
  async function readCentralDirectory(src) {
    if (src.size < 22) throw new Error("File is too small to be an APK (zip).");
    var tailLen = Math.min(src.size, 22 + 65535);
    var tail = await src.read(src.size - tailLen, tailLen);
    var dv = view(tail), eocd = -1;
    for (var i = tail.length - 22; i >= 0; i--) {
      if (u32(dv, i) === 0x06054b50 && i + 22 + u16(dv, i + 20) === tail.length) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error("No zip end-of-central-directory found — this is not a readable APK/zip, or the file is truncated.");
    var count = u16(dv, eocd + 10), cdSize = u32(dv, eocd + 12), cdOff = u32(dv, eocd + 16);
    if (count === 0xffff || cdSize === 0xffffffff || cdOff === 0xffffffff) {
      // ZIP64: locator sits 20 bytes before the EOCD
      var loc = eocd - 20;
      if (loc < 0 || u32(dv, loc) !== 0x07064b50) throw new Error("ZIP64 file without a readable ZIP64 locator.");
      var z64off = u64(dv, loc + 8);
      if (z64off === null || z64off + 56 > src.size) throw new Error("ZIP64 directory offset out of range.");
      var z = view(await src.read(z64off, 56));
      if (u32(z, 0) !== 0x06064b50) throw new Error("ZIP64 end record not found where the locator points.");
      count = u64(z, 32); cdSize = u64(z, 40); cdOff = u64(z, 48);
      if (count === null || cdSize === null || cdOff === null) throw new Error("ZIP64 directory too large to read safely.");
    }
    if (cdOff + cdSize > src.size || cdSize > 256 * 1024 * 1024) throw new Error("Zip central directory is out of range — truncated or corrupt file.");
    var cd = await src.read(cdOff, cdSize), c = view(cd), entries = [], p = 0;
    var dec = new TextDecoder("utf-8");
    for (var n = 0; n < count; n++) {
      if (p + 46 > cd.length || u32(c, p) !== 0x02014b50) throw new Error("Zip central directory is corrupt at entry " + n + ".");
      var nameLen = u16(c, p + 28), extraLen = u16(c, p + 30), commentLen = u16(c, p + 32);
      var e = {
        flags: u16(c, p + 8), method: u16(c, p + 10),
        compSize: u32(c, p + 20), size: u32(c, p + 24), localOff: u32(c, p + 42),
        name: dec.decode(cd.subarray(p + 46, p + 46 + nameLen))
      };
      // ZIP64 extra field 0x0001: only the sentinel fields, in fixed order
      var xp = p + 46 + nameLen, xEnd = xp + extraLen;
      while (xp + 4 <= xEnd) {
        var tag = u16(c, xp), len = u16(c, xp + 2), q = xp + 4;
        if (tag === 0x0001) {
          if (e.size === 0xffffffff) { e.size = u64(c, q); q += 8; }
          if (e.compSize === 0xffffffff) { e.compSize = u64(c, q); q += 8; }
          if (e.localOff === 0xffffffff) { e.localOff = u64(c, q); q += 8; }
        }
        xp += 4 + len;
      }
      entries.push(e);
      p += 46 + nameLen + extraLen + commentLen;
    }
    return entries;
  }

  async function entryDataOffset(src, e) {
    if (e.localOff === null || e.localOff + 30 > src.size) return null;
    var h = view(await src.read(e.localOff, 30));
    if (u32(h, 0) !== 0x04034b50) return null;
    return e.localOff + 30 + u16(h, 26) + u16(h, 28);
  }

  /* First ELF_READ_CAP bytes of an entry; null + reason when undecidable. */
  async function entryHead(src, e, dataOff, inflateRaw) {
    if (e.flags & 1) return { error: "zip entry is encrypted" };
    if (e.method === 0) {
      var n = Math.min(e.size, ELF_READ_CAP);
      if (dataOff + n > src.size) return { error: "stored entry runs past end of file (truncated)" };
      return { bytes: await src.read(dataOff, n) };
    }
    if (e.method === 8) {
      if (dataOff + e.compSize > src.size) return { error: "compressed entry runs past end of file (truncated)" };
      try { return { bytes: await inflateRaw(await src.read(dataOff, e.compSize), ELF_READ_CAP) }; }
      catch (err) { return { error: "deflate stream could not be decompressed (" + err.message + ")" }; }
    }
    return { error: "unsupported zip compression method " + e.method };
  }

  /* ---------- ELF: port of play16kb_check.py elf_load_aligns ---------- */
  function elfSegments(data, fullSize) {
    if (data.length < 20 || data[0] !== 0x7f || data[1] !== 0x45 || data[2] !== 0x4c || data[3] !== 0x46)
      return { error: "not a parseable ELF (truncated, malformed, or not ELF)" };
    var bits = data[4] === 2 ? 64 : data[4] === 1 ? 32 : null;
    if (!bits) return { error: "unknown ELF class " + data[4] };
    var le = data[5] === 1, dv = view(data);
    function H(o) { return dv.getUint16(o, le); }
    function W(o) { return dv.getUint32(o, le); }
    function Q(o) { var v = dv.getBigUint64(o, le); return v > BigInt(Number.MAX_SAFE_INTEGER) ? null : Number(v); }
    var need = bits === 64 ? 64 : 52;
    if (data.length < need) return { error: "ELF header truncated" };
    var phoff = bits === 64 ? Q(32) : W(28);
    var phentsize = H(bits === 64 ? 54 : 42), phnum = H(bits === 64 ? 56 : 44);
    var minEnt = bits === 64 ? 56 : 32;
    if (phoff === null || phentsize < minEnt || phnum === 0xffff)
      return { error: "ELF program header table is not in a form this checker can read safely" };
    if (phoff + phnum * phentsize > data.length)
      return { error: phoff + phnum * phentsize <= fullSize
        ? "ELF program headers sit beyond the first " + (ELF_READ_CAP / 1048576) + " MB this checker reads"
        : "ELF program header table runs past end of file (truncated)" };
    var aligns = [], loads = [], relros = [];
    for (var i = 0; i < phnum; i++) {
      var o = phoff + i * phentsize, type = W(o), vaddr, memsz, align, flags;
      if (bits === 64) { flags = W(o + 4); vaddr = Q(o + 16); memsz = Q(o + 40); align = Q(o + 48); }
      else { vaddr = W(o + 8); memsz = W(o + 20); flags = W(o + 24); align = W(o + 28); }
      if (vaddr === null || memsz === null || align === null) return { error: "ELF segment values out of safe range" };
      if (type === 1) { aligns.push(align); loads.push([vaddr, memsz, flags]); }
      else if (type === 0x6474e552) relros.push([vaddr, memsz]);
    }
    return { bits: bits, aligns: aligns, loads: loads, relros: relros };
  }

  /* Google's RELRO rule by mechanism — exact port of relro_16k(), including
   * the padded-RELRO shape a literal end-equality test false-flags
   * (observed in the paid tool's bench: KeePassDX libaes). */
  function relro16k(loads, relros) {
    if (!relros.length) return { ok: true, reason: "no GNU_RELRO segment" };
    for (var r = 0; r < relros.length; r++) {
      var va = relros[r][0], end = va + relros[r][1];
      var protLo = Math.floor(va / PAGE) * PAGE, protHi = Math.ceil(end / PAGE) * PAGE;
      for (var i = 0; i < loads.length; i++) {
        var lva = loads[i][0], lms = loads[i][1];
        if (!(loads[i][2] & 2)) continue;
        var parts = [[lva, Math.min(lva + lms, va)], [Math.max(lva, end), lva + lms]];
        for (var k = 0; k < 2; k++) {
          var lo = parts[k][0], hi = parts[k][1];
          if (lo < hi && lo < protHi && hi > protLo)
            return { ok: false, reason: "GNU_RELRO ends at 0x" + end.toString(16) +
              " and writable data falls inside the 16 KB-rounded read-only range 0x" +
              protLo.toString(16) + "–0x" + protHi.toString(16) };
        }
      }
    }
    return { ok: true, reason: "no writable data in the 16 KB-rounded RELRO protection range" };
  }

  /* ---------- the check ----------
   * src: { size, read(offset,length)->Promise<Uint8Array> }
   * inflateRaw(bytes, cap)->Promise<Uint8Array>  (browser default below) */
  async function checkApk(src, inflateRaw) {
    inflateRaw = inflateRaw || browserInflateRaw;
    var entries = await readCentralDirectory(src);
    var names = entries.map(function (e) { return e.name; });
    if (names.indexOf("BundleConfig.pb") >= 0 || names.some(function (n) { return /(^|\/)manifest\/AndroidManifest\.xml$/.test(n); }))
      return { status: "aab", headline: "That is an Android App Bundle (.aab), not an APK",
        detail: "Bundles are split and re-packaged by Play, so checking the bundle directly would give you a verdict about a file no device installs. Build a universal APK (bundletool build-apks --mode=universal) or use your release APK, and drop that here.",
        findings: [], counts: {} };
    if (names.indexOf("AndroidManifest.xml") < 0)
      return { status: "not_apk", headline: "No AndroidManifest.xml at the root — this does not look like an APK",
        detail: "This checker only verdicts APK files. If this came out of a build, check you grabbed the .apk and not an intermediate archive.",
        findings: [], counts: {} };

    var libs = [], outside = [], libs32 = [];
    for (var i = 0; i < entries.length; i++) {
      var e = entries[i], parts = e.name.split("/");
      if (!e.name.endsWith(".so")) continue;
      if (!(parts.length === 3 && parts[0] === "lib")) { outside.push(e.name); continue; }
      if (parts[1] !== "arm64-v8a" && parts[1] !== "x86_64") { libs32.push(e.name); continue; }
      var lib = { path: e.name, abi: parts[1], blockers: [], risks: [] };
      var dataOff = await entryDataOffset(src, e);
      if (dataOff === null) { lib.risks.push("local zip header unreadable — library could not be examined"); libs.push(lib); continue; }
      var head = await entryHead(src, e, dataOff, inflateRaw);
      if (head.error) { lib.risks.push(head.error + " — library could not be examined"); libs.push(lib); continue; }
      var elf = elfSegments(head.bytes, e.size);
      if (elf.error) lib.risks.push(elf.error);
      else if (elf.bits !== 64) lib.risks.push("ELF is " + elf.bits + "-bit inside a 64-bit ABI folder");
      else if (!elf.aligns.length) lib.risks.push("ELF has no PT_LOAD segments");
      else {
        lib.minLoadAlign = Math.min.apply(null, elf.aligns);
        if (!elf.aligns.every(function (a) { return a >= PAGE; }))
          lib.blockers.push("ELF LOAD alignment is " + lib.minLoadAlign + " bytes, not 16384 — built with a pre-16 KB toolchain or flags");
        var rr = relro16k(elf.loads, elf.relros);
        lib.relroOk = rr.ok;
        if (!rr.ok) lib.blockers.push(rr.reason + " — this can crash on a 16 KB device even when LOAD alignment passes");
      }
      if (e.method === 0 && dataOff % PAGE !== 0)
        lib.risks.push("stored uncompressed at zip offset " + dataOff + " (offset mod 16384 = " + (dataOff % PAGE) +
          "). If this library is loaded directly from the APK it must sit on a 16 KB boundary (zipalign -P 16); this checker does not read your manifest's packaging flags, so this is flagged, not failed");
      lib.stored = e.method === 0;
      libs.push(lib);
    }

    var findings = [];
    libs.forEach(function (l) {
      if (l.blockers.length) findings.push({ severity: "blocker", where: l.path, what: l.blockers.concat(l.risks).join("; ") });
      else if (l.risks.length) findings.push({ severity: "check", where: l.path, what: l.risks.join("; ") });
    });
    if (outside.length) findings.push({ severity: "check", where: outside.slice(0, 4).join(", ") + (outside.length > 4 ? " (+" + (outside.length - 4) + " more)" : ""),
      what: "native .so outside lib/<abi>/ — code shipped in assets/ or elsewhere and extracted at runtime is not covered by this verdict, so no clean 16 KB claim can be made from this file alone" });
    if (!libs.length && libs32.length) findings.push({ severity: "check", where: libs32.length + " librar" + (libs32.length === 1 ? "y" : "ies") + ", 32-bit ABIs only",
      what: "no arm64-v8a/x86_64 libraries in this file. If this is a complete APK that is a Play 64-bit problem; if it is one split of several, check the split that carries the 64-bit libraries" });
    findings.sort(function (a, b) { return (a.severity === "blocker" ? 0 : 1) - (b.severity === "blocker" ? 0 : 1); });

    var blockers = findings.filter(function (f) { return f.severity === "blocker"; }).length;
    var status, headline, detail;
    if (blockers) {
      status = "fail";
      headline = "FAIL — " + blockers + " 64-bit librar" + (blockers === 1 ? "y is" : "ies are") + " not 16 KB compliant";
      detail = "From February 1, 2027, Google Play will not let apps targeting API 35+ release updates without 16 KB page-size support (Google's date — re-check it; Google moves dates). The libraries below are the reason, read from your own file.";
    } else if (findings.length) {
      status = "not_clean";
      headline = "NOT CLEAN — no definite 16 KB failure, but this file cannot be called clear";
      detail = "Every parseable 64-bit library passed ELF LOAD and RELRO. The items below are things this checker honestly cannot decide from the file alone — it flags them instead of guessing in either direction.";
    } else if (libs.length) {
      status = "no_native_blocker";
      headline = "No 16 KB native blocker found in this file";
      detail = libs.length + " 64-bit librar" + (libs.length === 1 ? "y" : "ies") + " checked: ELF LOAD alignment, GNU_RELRO rule, and stored-entry alignment all clean. That is the native-library question only — targetSdk, manifest flags, permissions and runtime behaviour were not checked here, and this is not a Play compliance verdict.";
    } else {
      status = "no_native_libs";
      headline = "No native libraries in this file";
      detail = "Per Google, apps with no native code (including SDKs) are already 16 KB compatible. One caution: if this is a base split rather than a complete APK, the native libraries may live in another split — check the file that carries them, or a universal APK.";
    }
    return { status: status, headline: headline, detail: detail,
      findings: findings.slice(0, 3), findingsTotal: findings.length,
      counts: { libs64: libs.length, libs32: libs32.length, outsideLib: outside.length, entries: entries.length },
      libs: libs };
  }

  async function browserInflateRaw(bytes, cap) {
    if (typeof DecompressionStream === "undefined")
      throw new Error("this browser has no DecompressionStream; try a current Chrome, Edge, Firefox or Safari");
    var stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
    var reader = stream.getReader(), chunks = [], total = 0;
    for (;;) {
      var r = await reader.read();
      if (r.done) break;
      chunks.push(r.value); total += r.value.length;
      if (total >= cap) { try { await reader.cancel(); } catch (e) {} break; }
    }
    var out = new Uint8Array(Math.min(total, cap)), p = 0;
    chunks.forEach(function (ch) { var n = Math.min(ch.length, out.length - p); if (n > 0) { out.set(ch.subarray(0, n), p); p += n; } });
    return out;
  }

  var api = { checkApk: checkApk, elfSegments: elfSegments, relro16k: relro16k, PAGE: PAGE };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  global.Apk16kb = api;
})(typeof window !== "undefined" ? window : globalThis);
