// Splits the call-audio (tap) track into per-voice labels after a capture
// (SAA-194). Spawned by server/src/pipeline/diarize.ts as its own pipeline
// step, after ingest and before extract — never by main.js, and never
// blocking or failing a capture: any error here is written to the sidecar's
// `error` field and the caller treats that as "nothing to apply", not as a
// pipeline failure.
//
// Usage: diarize <tap-16k.wav> <mic-16k.wav> <models-dir> <output.json>
//
// The mic file is used only for the host-echo check (SAA-194 §4): a short
// clip of the host talking alone, diarized the same way, to find the
// dropped voice on the tap track that's really the host's own leakage.
//
// With CLIPWISE_SAVE_HOST_PRINT=1 in the environment (SAA-260 step 3: the
// recorder sets it only while voice prints are on), that host reference is
// also written to host-print-<stem>.json beside the output, mode 600: the
// member's own print, for the recorder's store on this Mac. Without it, or
// when no reference could be built, no such file is written. The same flag
// decides whether the sidecar keeps each voice's embedding (SAA-243 item 7):
// only the recorder's voice prints read it, so without the flag the key is
// left out and nothing else in the sidecar changes.
//
// Mic-only mode (SAA-405 P1):
//
//   diarize --mic-only <mic.wav> <tap-16k.wav> <models-dir> <mic-diarize-<stem>.json>
//
// Splits the member's mic into its voices, for the recorder to pick the
// member's voice and assign mic lines (recorder/app/mic-split.js). The mic is
// the echo-cleaned copy when there is one (capture-cli.ts chooses). Every mic
// cluster is reported, each with a status (classifyMicClusters): under_min
// below minimumVoiceSeconds, bleed when it matches a far-end voice at or above
// micBleedCosineThreshold, otherwise kept. A short cluster is still reported,
// so the recorder can tell a second person under 15 s was there. The tap is
// diarized only to get the far-end voices for the bleed test; those embeddings
// are never written. A kept cluster's embedding is written only with
// CLIPWISE_SAVE_HOST_PRINT=1, as for the call's voices. Voice numbers are left
// to the recorder, which knows the call's own.
//
// No network, ever. `ModelHub.offlineMode = true` is set before the models
// are loaded — with it on, a missing or revision-mismatched cache throws a
// typed error instead of FluidAudio silently reaching HuggingFace (or, worse,
// deleting files at `models-dir` to make room for a redownload). The models
// directory itself is populated ahead of time by fetch-models.sh, never by
// this tool.

import AVFoundation
import FluidAudio
import Foundation

let arguments = CommandLine.arguments

// Maintenance-only path, used by fetch-models.sh, never by the pipeline: the
// one place in this whole tool where a network fetch is allowed.
// `OfflineDiarizerModels.load(from:)` downloads-if-missing/mismatched when
// `ModelHub.offlineMode` is left at its default (false) — this just calls it
// against a real HuggingFace connection and lets that happen, populating
// `<dir>` with the 7 model files, config.json, provenance.json and the
// `.fluidaudio-revision` marker the runtime path below requires.
if arguments.count == 3, arguments[1] == "--fetch-models" {
    // Same parent-directory convention as the runtime path above: the files
    // land at <targetParentDir>/speaker-diarization/, not directly in it.
    let targetParentDir = URL(fileURLWithPath: arguments[2])
    do {
        _ = try await OfflineDiarizerModels.load(from: targetParentDir)
        print("diarize: fetched models into \(targetParentDir.path)/speaker-diarization")
    } catch {
        FileHandle.standardError.write("diarize: fetch failed: \(error)\n".data(using: .utf8)!)
        exit(1)
    }
    exit(0)
}

// Regression check for clipExclusionRanges (SAA-199, 2026-09-29), the same
// plain-script/exit-code shape as pipeline/check-match-calendar.ts on the
// server side: no models, no audio, no live dependency — just the pure
// function against the three cases its own comment describes.
//
// Usage: diarize --check-clip-exclusion
if arguments.count == 2, arguments[1] == "--check-clip-exclusion" {
    struct Case { let name: String; let hostVoiceRanges: [ClipRange]; let micSpeechRanges: [(Double, Double)]; let expected: [(Double, Double)] }
    let cases: [Case] = [
        Case(
            name: "no host reference at all -> exclude all mic speech",
            hostVoiceRanges: [], micSpeechRanges: [(0, 10), (20, 30)],
            expected: [(0, 10), (20, 30)]),
        Case(
            name: "reference existed, no cluster reached the cut-off -> exclude all mic speech",
            hostVoiceRanges: [], micSpeechRanges: [(5, 12)],
            expected: [(5, 12)]),
        Case(
            name: "reference with host cluster(s) found -> exclude only the host ranges",
            hostVoiceRanges: [ClipRange(start: 5, end: 8)], micSpeechRanges: [(0, 10), (20, 30)],
            expected: [(5, 8)]),
    ]
    var failures = 0
    for c in cases {
        let got = clipExclusionRanges(hostVoiceRanges: c.hostVoiceRanges, micSpeechRanges: c.micSpeechRanges)
        let ok = got.count == c.expected.count
            && zip(got, c.expected).allSatisfy { $0.0 == $1.0 && $0.1 == $1.1 }
        print("\(ok ? "PASS" : "FAIL") \(c.name): got \(got)")
        if !ok { failures += 1 }
    }
    print("\n\(cases.count - failures)/\(cases.count) passed")
    exit(failures == 0 ? 0 : 1)
}

// Regression check for hostPrintPath (SAA-260 step 3): no models, no audio.
//
// Usage: diarize --check-host-print-path
if arguments.count == 2, arguments[1] == "--check-host-print-path" {
    let cases: [(name: String, output: String, expected: String?)] = [
        ("the sidecar's own name", "/d/diarize-2026-10-31T10-00-00Z.json", "/d/host-print-2026-10-31T10-00-00Z.json"),
        ("the early run's name (.json.early)", "/d/diarize-2026-10-31T10-00-00Z.json.early", "/d/host-print-2026-10-31T10-00-00Z.json"),
        ("control: a name not starting diarize- gets no host print", "/d/other-2026-10-31T10-00-00Z.json", nil),
        ("control: a name not ending .json gets no host print", "/d/diarize-2026-10-31T10-00-00Z.txt", nil),
    ]
    var failures = 0
    for c in cases {
        let got = hostPrintPath(forOutput: c.output)
        let ok = got == c.expected
        print("\(ok ? "PASS" : "FAIL") \(c.name)\(ok ? "" : " — got \(got ?? "nil"), expected \(c.expected ?? "nil")")")
        if !ok { failures += 1 }
    }
    print("\n\(cases.count - failures)/\(cases.count) passed")
    exit(failures == 0 ? 0 : 1)
}

// Regression check for keepsVoiceEmbeddings and VoiceOut's encoding (SAA-243
// item 7): no models, no audio.
//
// Usage: diarize --check-sidecar-embedding
if arguments.count == 2, arguments[1] == "--check-sidecar-embedding" {
    let flag = "CLIPWISE_SAVE_HOST_PRINT"
    let gates: [(name: String, env: [String: String], expected: Bool)] = [
        ("no flag: the embedding is left out", [:], false),
        ("flag \"0\": left out", [flag: "0"], false),
        ("flag \"true\": left out (only \"1\" counts, as for the host print)", [flag: "true"], false),
        ("flag \"1\": kept", [flag: "1"], true),
    ]
    var failures = 0
    for g in gates {
        let got = keepsVoiceEmbeddings(g.env)
        let ok = got == g.expected
        print("\(ok ? "PASS" : "FAIL") \(g.name)\(ok ? "" : " — got \(got)")")
        if !ok { failures += 1 }
    }
    // The sidecar's voice as the run builds it, encoded as writeSidecar does.
    func encoded(_ env: [String: String]) -> [String: Any] {
        let voice = VoiceOut(
            voiceIndex: 1, sourceLabel: "S1", totalSeconds: 30,
            embedding: keepsVoiceEmbeddings(env) ? [0.25, -0.5, 0.125] : nil,
            clipRanges: [ClipRange(start: 1, end: 2)])
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        let data = try! encoder.encode(voice)
        return try! JSONSerialization.jsonObject(with: data) as! [String: Any]
    }
    let off = encoded([:])
    let on = encoded([flag: "1"])
    let others = ["clipRanges", "sourceLabel", "totalSeconds", "voiceIndex"]
    let shapes: [(name: String, ok: Bool)] = [
        ("without the flag the encoded voice has no embedding key", off["embedding"] == nil),
        ("control: with the flag the encoded voice has it, with its numbers", (on["embedding"] as? [Double]) == [0.25, -0.5, 0.125]),
        ("every other key is there either way, with the same values",
         Set(off.keys) == Set(others) && Set(on.keys) == Set(others + ["embedding"])
            && others.allSatisfy { NSDictionary(dictionary: [$0: off[$0]!]).isEqual(to: [$0: on[$0]!]) }),
    ]
    for s in shapes {
        print("\(s.ok ? "PASS" : "FAIL") \(s.name)")
        if !s.ok { failures += 1 }
    }
    let total = gates.count + shapes.count
    print("\n\(total - failures)/\(total) passed")
    exit(failures == 0 ? 0 : 1)
}

// Regression check for the mic-only mode's cluster rules (SAA-405 P1): no
// models, no audio. Runs against VoiceRules' own values, so moving either one
// past its edge fails a case.
//
// Usage: diarize --check-mic-split
if arguments.count == 2, arguments[1] == "--check-mic-split" {
    var failures = 0
    func expect(_ name: String, _ got: String, _ expected: String) {
        let ok = got == expected
        print("\(ok ? "PASS" : "FAIL") \(name)\(ok ? "" : " — got \(got), expected \(expected)")")
        if !ok { failures += 1 }
    }
    // The 15 s edge: below it a cluster counts toward no voice.
    expect("14.99 s is under_min", micClusterStatus(totalSeconds: 14.99, bleedSimilarity: nil), "under_min")
    expect("15.0 s is kept", micClusterStatus(totalSeconds: 15.0, bleedSimilarity: nil), "kept")
    // The 0.55 bleed edge, at or above it a far-end voice.
    expect("bleed 0.5499 is kept", micClusterStatus(totalSeconds: 60, bleedSimilarity: 0.5499), "kept")
    expect("bleed 0.55 is bleed", micClusterStatus(totalSeconds: 60, bleedSimilarity: 0.55), "bleed")
    expect("no far-end voice to compare is kept", micClusterStatus(totalSeconds: 60, bleedSimilarity: nil), "kept")
    expect("short and bleed both is under_min (short counts first)", micClusterStatus(totalSeconds: 5, bleedSimilarity: 0.9), "under_min")
    // Every cluster is counted, before any rule: a short one is reported, not dropped.
    let a: [Float] = [1, 0, 0]
    let b: [Float] = [0, 1, 0]
    let c: [Float] = [0, 0, 1]
    let decided = classifyMicClusters(
        [MicClusterIn(label: "S2", totalSeconds: 40, embedding: b),
         MicClusterIn(label: "S1", totalSeconds: 90, embedding: a),
         MicClusterIn(label: "S3", totalSeconds: 6, embedding: b),
         MicClusterIn(label: "S4", totalSeconds: 30, embedding: c)],
        farEnd: [c])
    expect("every cluster reported, in label order", decided.map { $0.label }.joined(separator: ","), "S1,S2,S3,S4")
    expect("statuses: two kept, one under_min, one bleed",
           decided.map { $0.status }.joined(separator: ","), "kept,kept,under_min,bleed")
    expect("bleed similarity reported against the best far-end voice",
           decided.map { $0.bleedSimilarity.map { String(format: "%.2f", $0) } ?? "nil" }.joined(separator: ","), "0.00,0.00,0.00,1.00")
    expect("no far-end voices: similarity nil, nothing is bleed",
           classifyMicClusters([MicClusterIn(label: "S1", totalSeconds: 20, embedding: a)], farEnd: [])
               .map { "\($0.status)/\($0.bleedSimilarity.map { "\($0)" } ?? "nil")" }.joined(), "kept/nil")

    // Clip ranges for kept mic clusters (SAA-405 R1). Seconds. S1's first two
    // segments are 0.3 s apart (one stretch, as selectClips joins them); far-end
    // speech cuts into S1 twice; bleed S4 talks over S2 at 24-25; S3 (6 s) and
    // S4 each have stretches long enough for a clip if their status let them.
    let micSegs: [(label: String, start: Double, end: Double)] = [
        ("S1", 0, 10), ("S1", 10.3, 14), ("S1", 40, 53.5),
        ("S2", 20, 27), ("S2", 60, 61),
        ("S3", 30, 35),
        ("S4", 24, 25), ("S4", 70, 80)]
    let farEndSpeech: [(Double, Double)] = [(5.5, 8), (45, 50)]
    let clipDecided = classifyMicClusters(
        [MicClusterIn(label: "S1", totalSeconds: 90, embedding: a),
         MicClusterIn(label: "S2", totalSeconds: 40, embedding: b),
         MicClusterIn(label: "S3", totalSeconds: 6, embedding: b),
         MicClusterIn(label: "S4", totalSeconds: 30, embedding: c)],
        farEnd: [c])
    let clips = micClipRanges(clipDecided, segments: micSegs, farEndSpeech: farEndSpeech)
    func shown(_ r: [ClipRange]?) -> String { r.map { $0.map { "\($0.start)-\($0.end)" }.joined(separator: " ") } ?? "none" }
    expect("clip fixture: kept, kept, under_min, bleed", clipDecided.map { $0.status }.joined(separator: ","), "kept,kept,under_min,bleed")
    expect("S1 (kept): longest clean stretch first, one across its own 0.3 s gap, none over far-end speech",
           shown(clips["S1"]), "8.0-14.0 0.0-5.5 40.0-45.0")
    expect("S2 (kept): its clip stops where bleed S4 talks over it", shown(clips["S2"]), "20.0-24.0")
    expect("S3 (under_min): no ranges", shown(clips["S3"]), "none")
    expect("S4 (bleed): no ranges", shown(clips["S4"]), "none")
    expect("ranges for kept clusters only", clips.keys.sorted().joined(separator: ","), "S1,S2")
    // Inside its cluster: within one stretch of its own segments joined over
    // gaps of 0.5 s or less; also 4-6 s, clear of every other mic cluster's
    // segments and of far-end speech.
    func stretches(_ label: String) -> [(Double, Double)] {
        var out: [(Double, Double)] = []
        for s in micSegs.filter({ $0.label == label }).sorted(by: { $0.start < $1.start }) {
            if let last = out.last, s.start - last.1 <= 0.5 { out[out.count - 1].1 = max(last.1, s.end) } else { out.append((s.start, s.end)) }
        }
        return out
    }
    func inside(_ label: String, _ r: ClipRange) -> Bool { stretches(label).contains { $0.0 <= r.start && r.end <= $0.1 } }
    func clear(_ label: String, _ r: ClipRange) -> Bool {
        (micSegs.filter { $0.label != label }.map { ($0.start, $0.end) } + farEndSpeech).allSatisfy { r.end <= $0.0 || $0.1 <= r.start }
    }
    let misplaced = clips.flatMap { label, ranges in
        ranges.filter { !inside(label, $0) || !clear(label, $0) || $0.end - $0.start < 4 || $0.end - $0.start > 6 }.map { "\(label):\($0.start)-\($0.end)" }
    }
    expect("every range inside its own cluster's stretches, 4-6 s, clear of other clusters and far-end speech",
           misplaced.isEmpty ? "all" : misplaced.joined(separator: " "), "all")
    expect("control: a range in another cluster's time is not inside S1",
           "\(inside("S1", ClipRange(start: 20, end: 24)))/\(inside("S2", ClipRange(start: 20, end: 24)))", "false/true")
    // The file as the run writes it (micClustersOut): clipRanges on a kept
    // cluster, no such key on under_min or bleed.
    let fileEncoder = JSONEncoder()
    fileEncoder.outputFormatting = [.sortedKeys]
    let encodedClusters = micClustersOut(clipDecided, clips: clips, keepEmbeddings: false).map {
        try! JSONSerialization.jsonObject(with: try! fileEncoder.encode($0)) as! [String: Any]
    }
    expect("encoded: clipRanges counts by cluster (S1, S2, S3, S4)",
           encodedClusters.map { ($0["clipRanges"] as? [Any]).map { "\($0.count)" } ?? "absent" }.joined(separator: ","), "3,1,absent,absent")
    let total = 19
    print("\n\(total - failures)/\(total) passed")
    exit(failures == 0 ? 0 : 1)
}

#if arch(arm64)
#else
FileHandle.standardError.write(
    "diarize: skipped — Apple Silicon only, this Mac's arch is not arm64\n".data(using: .utf8)!)
exit(3)
#endif

// The mic-only mode (SAA-405 P1) takes the mic first: it is the file being split.
let micOnly = arguments.count == 6 && arguments[1] == "--mic-only"
let positional = Array(arguments.dropFirst(micOnly ? 2 : 1))
guard positional.count == 4 else {
    FileHandle.standardError.write(
        ("usage: diarize <tap-16k.wav> <mic-16k.wav> <models-dir> <output.json>\n" +
            "       diarize --mic-only <mic.wav> <tap-16k.wav> <models-dir> <mic-diarize-output.json>\n").data(
            using: .utf8)!)
    exit(2)
}
let tapPath = micOnly ? positional[1] : positional[0]
let micPath = micOnly ? positional[0] : positional[1]
// The PARENT of where the models actually live. FluidAudio's ModelHub joins
// `repo.folderName` ("speaker-diarization" for the diarizer repo — confirmed
// against Sources/FluidAudio/ModelNames.swift) onto whatever directory is
// passed to `OfflineDiarizerModels.load(from:)`, so the 7 model files and
// the `.fluidaudio-revision` marker sit at `<modelsParentDir>/speaker-
// diarization/`, one level below this argument — not directly inside it.
let modelsParentDir = URL(fileURLWithPath: positional[2])
let outputPath = positional[3]

// Cosine-similarity cut-off for the host-echo check (SAA-194 §4) — a
// completely different quantity from the diarizer's own clustering
// threshold below, and never derived from it. From SAA-94 experiment C's
// cross-call similarity matrix: true (same-person) matches scored
// 0.83-0.96, wrong pairs at most 0.305. A host echo is the same voice
// recorded twice, so it should score in the true-match range — this sits
// with margin on both sides of that gap.
let hostEchoCosineThreshold: Float = 0.55

// Cosine-similarity cut-off for classifying a MIC-track diarized cluster as
// the host's own voice vs. bleed (SAA-199's "keep mic segments only where
// the host-reference match says Jon is speaking"). A different comparison
// from hostEchoCosineThreshold above — that one matches a whole TAP voice
// cluster against the host reference; this matches a whole MIC voice
// cluster against it — and not assumed to share its value.
//
// Calibrated from the only two clean-control mic clusters measured so far
// (09-14 sync, AirPods — bleed is not physically possible there): a real
// Jon cluster scored 0.918, and a non-speech noise cluster scored 0.510.
// The cut-off sits in the upper half of that gap rather than at its
// midpoint, because SAA-199's correct-or-absent rule makes a false keep
// (someone else's words landing under Jon's name) worse than a false drop
// (losing some of his own) — a cluster has to look confidently like Jon,
// not just more like Jon than not, to be classified host. Revisit once
// more clean-control data exists — this is two points, not a distribution.
let hostClusterCosineThreshold: Float = 0.75

// The diarizer's own clustering threshold — one of many OfflineDiarizerConfig
// parameters below, all set to fluidaudiocli's offline-mode defaults
// (ProcessCommand.swift's ParsedArgs), because this is the exact
// configuration SAA-94 experiment C validated against the Fathom answer
// keys. Coincidentally also 0.6, fluidaudiocli's own default — not derived
// from hostEchoCosineThreshold above, which measures something else
// entirely (voice-to-voice similarity, not segmentation/clustering).
let diarizationClusteringThreshold: Double = 0.6

// A diarized voice with less total speech than this is folded back onto
// `them` rather than becoming its own Voice N (SAA-194, addition/fix
// 2026-09-24 #2). Found empirically: the first 09-08 "4th voice" (7.3s)
// looked like host echo only because Fathom's start-only timestamps
// overlap whoever spoke during the host's own turns — a handful of short
// interjections from someone else, misread as "100% Jon." 15s is well
// above that scale (five ~1.5s interjections) while still comfortably
// below any real participant's contribution to a multi-minute call.
// The mic-only mode uses the same value (SAA-405 decision 8), so it lives in
// VoiceRules, which the checks can reach before this line has run.
let minimumVoiceSeconds: Double = VoiceRules.minimumVoiceSeconds

// Values the mic-only mode's rules need, as static members so the pure checks
// near the top of this file can read them (a top-level `let` there would not
// yet be set).
enum VoiceRules {
    static let minimumVoiceSeconds: Double = 15.0
    // A mic cluster this close to any far-end voice is bleed, the far end
    // heard through the room (SAA-405 decision 4). Its own value, not
    // hostEchoCosineThreshold's, though both are 0.55 today.
    static let micBleedCosineThreshold: Float = 0.55
}

// One mic cluster's status (SAA-405 P1). Short counts first: a cluster under
// the minimum is under_min whatever it matches, so the recorder sees it.
func micClusterStatus(
    totalSeconds: Double, bleedSimilarity: Float?,
    minimumSeconds: Double = VoiceRules.minimumVoiceSeconds,
    bleedThreshold: Float = VoiceRules.micBleedCosineThreshold
) -> String {
    if totalSeconds < minimumSeconds { return "under_min" }
    if let bleedSimilarity, bleedSimilarity >= bleedThreshold { return "bleed" }
    return "kept"
}

struct MicClusterIn {
    let label: String
    let totalSeconds: Double
    let embedding: [Float]
}

struct MicClusterDecision {
    let label: String
    let totalSeconds: Double
    let embedding: [Float]
    let status: String
    let bleedSimilarity: Float?
}

// Every mic cluster, in label order, each with its status and its best score
// against the far-end voices (nil when there are none). None is left out.
func classifyMicClusters(_ clusters: [MicClusterIn], farEnd: [[Float]]) -> [MicClusterDecision] {
    clusters.sorted { $0.label < $1.label }.map { c in
        let bleed = farEnd.map { cosineSimilarity(c.embedding, $0) }.max()
        return MicClusterDecision(
            label: c.label, totalSeconds: c.totalSeconds, embedding: c.embedding,
            status: micClusterStatus(totalSeconds: c.totalSeconds, bleedSimilarity: bleed),
            bleedSimilarity: bleed)
    }
}

// Clip ranges for naming each kept mic cluster (SAA-405 R1), chosen as the
// call's voices' are (selectClips): from the cluster's own segments, never
// over another mic cluster's speech, whatever that cluster's status (a short
// or bleed voice underneath still colours the clip), and never over far-end
// speech (the tap's segments). Under_min and bleed clusters get no entry.
// Times are in the mic file this run split: the echo-cleaned copy when there
// is one, else the raw mic (the output's `input`).
func micClipRanges(
    _ decided: [MicClusterDecision], segments: [(label: String, start: Double, end: Double)],
    farEndSpeech: [(Double, Double)]
) -> [String: [ClipRange]] {
    var ranges: [String: [ClipRange]] = [:]
    for d in decided where d.status == "kept" {
        let own = segments.filter { $0.label == d.label }.map { ($0.start, $0.end) }
        let others = segments.filter { $0.label != d.label }.map { ($0.start, $0.end) }
        ranges[d.label] = selectClips(ownSegments: own, otherVoiceSegments: others, micSpeechRanges: farEndSpeech)
    }
    return ranges
}

struct MicClusterOut: Codable {
    let label: String
    let totalSeconds: Double
    let status: String
    let bleedSimilarity: Float?
    // Kept clusters only, and only with CLIPWISE_SAVE_HOST_PRINT=1.
    let embedding: [Float]?
    // Kept clusters only (SAA-405 R1): [] when no clean stretch was long
    // enough; left out of the file for under_min and bleed.
    let clipRanges: [ClipRange]?
}

// The clusters as the file carries them. --check-mic-split encodes these too.
func micClustersOut(_ decided: [MicClusterDecision], clips: [String: [ClipRange]], keepEmbeddings: Bool) -> [MicClusterOut] {
    decided.map {
        MicClusterOut(label: $0.label, totalSeconds: $0.totalSeconds, status: $0.status,
                      bleedSimilarity: $0.bleedSimilarity,
                      embedding: keepEmbeddings && $0.status == "kept" ? $0.embedding : nil,
                      clipRanges: clips[$0.label])
    }
}

struct MicSegmentOut: Codable {
    let start: Double
    let end: Double
    let label: String
}

struct MicDiarizeOut: Codable {
    let version: Int
    let model: String
    let modelRevision: String
    // "aec" for the echo-cleaned mic, "raw" otherwise, by the file's name.
    let input: String
    let minimumVoiceSeconds: Double
    let bleedThreshold: Float
    let processingTimeSeconds: Double
    let clusters: [MicClusterOut]
    let segments: [MicSegmentOut]
    let error: String?
}

func writeMicDiarize(_ out: MicDiarizeOut) {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
    guard let data = try? encoder.encode(out) else {
        FileHandle.standardError.write("diarize: failed to encode the mic-only output\n".data(using: .utf8)!)
        return
    }
    try? data.write(to: URL(fileURLWithPath: outputPath))
}

func micInputKind(_ path: String) -> String {
    path.hasSuffix(".aec.wav") ? "aec" : "raw"
}

// The mic-only run (SAA-405 P1): the mic split, the tap split for the bleed
// test, one file out. Throws to the caller's catch, which writes the error.
func runMicOnly(manager: OfflineDiarizerManager, modelRevision: String) async throws {
    guard FileManager.default.fileExists(atPath: micPath) else {
        throw NSError(domain: "diarize", code: 3, userInfo: [NSLocalizedDescriptionKey: "no mic file at \(micPath)"])
    }
    // Without the tap there is nothing to test bleed against, and a far-end
    // voice could pass as a room voice: refused rather than guessed.
    guard FileManager.default.fileExists(atPath: tapPath) else {
        throw NSError(domain: "diarize", code: 4, userInfo: [NSLocalizedDescriptionKey: "no tap file at \(tapPath)"])
    }
    let start = Date()
    let micResult = try await manager.process(URL(fileURLWithPath: micPath))
    let tapResult = try await manager.process(URL(fileURLWithPath: tapPath))
    let processingTime = Date().timeIntervalSince(start)

    let farEnd = meanEmbeddings(tapResult.segments).values.map { $0.embedding }
    let decided = classifyMicClusters(
        meanEmbeddings(micResult.segments).map { MicClusterIn(label: $0.key, totalSeconds: $0.value.totalSeconds, embedding: $0.value.embedding) },
        farEnd: farEnd)
    for d in decided {
        FileHandle.standardError.write(
            ("diarize: mic-only cluster \(d.label) — \(String(format: "%.1f", d.totalSeconds))s, " +
                "bleed_similarity=\(d.bleedSimilarity.map { String(format: "%.3f", $0) } ?? "none"), \(d.status)\n").data(using: .utf8)!)
    }
    let clips = micClipRanges(
        decided,
        segments: micResult.segments.map { (label: $0.speakerId, start: Double($0.startTimeSeconds), end: Double($0.endTimeSeconds)) },
        farEndSpeech: tapResult.segments.map { (Double($0.startTimeSeconds), Double($0.endTimeSeconds)) })
    for d in decided where d.status == "kept" {
        FileHandle.standardError.write(
            "diarize: mic-only cluster \(d.label) — \(clips[d.label]?.count ?? 0) clip(s) selected for naming\n".data(using: .utf8)!)
    }
    let keep = keepsVoiceEmbeddings(ProcessInfo.processInfo.environment)
    writeMicDiarize(MicDiarizeOut(
        version: 1, model: "fluidaudio-community-1", modelRevision: modelRevision,
        input: micInputKind(micPath),
        minimumVoiceSeconds: VoiceRules.minimumVoiceSeconds,
        bleedThreshold: VoiceRules.micBleedCosineThreshold,
        processingTimeSeconds: processingTime,
        clusters: micClustersOut(decided, clips: clips, keepEmbeddings: keep),
        segments: micResult.segments.map {
            MicSegmentOut(start: Double($0.startTimeSeconds), end: Double($0.endTimeSeconds), label: $0.speakerId)
        },
        error: nil))
    FileHandle.standardError.write(
        ("diarize: mic-only — \(decided.count) cluster(s): " +
            "kept=\(decided.filter { $0.status == "kept" }.count) " +
            "under_min=\(decided.filter { $0.status == "under_min" }.count) " +
            "bleed=\(decided.filter { $0.status == "bleed" }.count), " +
            "\(String(format: "%.1f", processingTime))s, input=\(micInputKind(micPath))\n").data(using: .utf8)!)
}

// Clip selection for naming (SAA-195): up to this many clips per voice, each
// within this length range, single-voice only — no overlap with another
// surviving voice's speech, and no overlap with any mic-track speech at all
// (so the clip is never colored by the host also talking underneath it).
// Static members, as VoiceRules', so --check-mic-split near the top of this
// file reads them set (SAA-405 R1): a top-level `let` there would still be 0.
enum ClipRules {
    static let maxClipsPerVoice = 3
    static let minClipSeconds: Double = 4.0
    static let maxClipSeconds: Double = 6.0
}

struct ClipRange: Codable {
    let start: Double
    let end: Double
}

struct VoiceOut: Codable {
    let voiceIndex: Int
    let sourceLabel: String  // FluidAudio's own "S1"/"S2"/... — kept for traceability only
    let totalSeconds: Double
    // nil without CLIPWISE_SAVE_HOST_PRINT=1 (keepsVoiceEmbeddings), and then
    // left out of the sidecar: the synthesized encoder skips a nil optional.
    let embedding: [Float]?
    let clipRanges: [ClipRange]
}

// Whether the sidecar keeps each voice's embedding (SAA-243 item 7): only
// while the recorder's voice prints are on, the same flag and the same "1" as
// writeHostPrint's.
func keepsVoiceEmbeddings(_ env: [String: String]) -> Bool {
    return env["CLIPWISE_SAVE_HOST_PRINT"] == "1"
}

// voiceIndex is nil for a diarized segment that exists (FluidAudio found
// speech there) but was excluded from `voices` — either dropped as host
// echo or folded back for being under minimumVoiceSeconds. That's a
// different fact from "no diarized coverage here at all" (a true gap under
// a whisper segment), and the caller (pipeline/diarize.ts) needs to tell
// them apart: an excluded segment's time range must stay on `them`, not
// get swept into the nearest surviving voice by its gap-filling fallback.
struct SegmentOut: Codable {
    let start: Double
    let end: Double
    let voiceIndex: Int?
}

struct DiarizeSidecar: Codable {
    let model: String
    let modelRevision: String
    let clusteringThreshold: Double
    let hostEchoThreshold: Float
    let hostClusterThreshold: Float
    let processingTimeSeconds: Double
    let voices: [VoiceOut]
    let segments: [SegmentOut]
    let hostEchoSourceLabel: String?
    let hostEchoSimilarity: Float?
    // Time ranges on the MIC track classified as the host's own voice
    // (SAA-199), not bleed — every mic cluster scoring >= hostClusterThreshold
    // against the host reference embedding. Empty when no host reference
    // could be built at all (see below): with nothing to compare against,
    // nothing is claimed as host, which is the same drop-by-default posture
    // as everywhere else this ships.
    let hostVoiceRanges: [ClipRange]
    let error: String?
}

func writeSidecar(_ sidecar: DiarizeSidecar) {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
    guard let data = try? encoder.encode(sidecar) else {
        FileHandle.standardError.write("diarize: failed to encode sidecar\n".data(using: .utf8)!)
        return
    }
    try? data.write(to: URL(fileURLWithPath: outputPath))
}

// Where the member's own print goes for a given sidecar path (SAA-260 step
// 3): diarize-<stem>.json or diarize-<stem>.json.early ->
// host-print-<stem>.json in the same folder. Anything else -> nil, and no
// print is written.
func hostPrintPath(forOutput output: String) -> String? {
    let url = URL(fileURLWithPath: output)
    var name = url.lastPathComponent
    if name.hasSuffix(".early") { name = String(name.dropLast(".early".count)) }
    guard name.hasPrefix("diarize-"), name.hasSuffix(".json") else { return nil }
    let stem = name.dropFirst("diarize-".count).dropLast(".json".count)
    guard !stem.isEmpty else { return nil }
    return url.deletingLastPathComponent().appendingPathComponent("host-print-\(stem).json").path
}

struct HostPrintOut: Codable {
    let model: String
    let modelRevision: String
    let seconds: Double
    let embedding: [Float]
}

// Written only when CLIPWISE_SAVE_HOST_PRINT=1, mode 600. A failure is logged
// and changes nothing else: the sidecar is still written.
func writeHostPrint(_ hostPrint: HostPrintOut) {
    guard ProcessInfo.processInfo.environment["CLIPWISE_SAVE_HOST_PRINT"] == "1" else { return }
    guard let path = hostPrintPath(forOutput: outputPath) else {
        FileHandle.standardError.write("diarize: host print — output name not diarize-<stem>.json, not written\n".data(using: .utf8)!)
        return
    }
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.sortedKeys]
    guard let data = try? encoder.encode(hostPrint),
          FileManager.default.createFile(atPath: path, contents: data, attributes: [.posixPermissions: 0o600])
    else {
        FileHandle.standardError.write("diarize: host print — could not write it\n".data(using: .utf8)!)
        return
    }
    FileHandle.standardError.write("diarize: host print written (\(String(format: "%.1f", hostPrint.seconds))s of mic audio)\n".data(using: .utf8)!)
}

func fail(_ message: String) -> Never {
    if micOnly {
        writeMicDiarize(MicDiarizeOut(
            version: 1, model: "fluidaudio-community-1", modelRevision: "", input: micInputKind(micPath),
            minimumVoiceSeconds: VoiceRules.minimumVoiceSeconds, bleedThreshold: VoiceRules.micBleedCosineThreshold,
            processingTimeSeconds: 0, clusters: [], segments: [], error: message))
        FileHandle.standardError.write("diarize: \(message)\n".data(using: .utf8)!)
        exit(1)
    }
    writeSidecar(
        DiarizeSidecar(
            model: "fluidaudio-community-1", modelRevision: "",
            clusteringThreshold: diarizationClusteringThreshold,
            hostEchoThreshold: hostEchoCosineThreshold, hostClusterThreshold: hostClusterCosineThreshold,
            processingTimeSeconds: 0, voices: [], segments: [],
            hostEchoSourceLabel: nil, hostEchoSimilarity: nil, hostVoiceRanges: [], error: message))
    FileHandle.standardError.write("diarize: \(message)\n".data(using: .utf8)!)
    exit(1)
}

// Duration-weighted mean embedding per FluidAudio speaker label — the same
// rule SAA-94's scratch scoring (embed_compare.py) used for the titanet and
// FluidAudio comparisons.
func meanEmbeddings(_ segments: [TimedSpeakerSegment]) -> [String: (embedding: [Float], totalSeconds: Double)]
{
    var sums: [String: [Float]] = [:]
    var weights: [String: Double] = [:]
    for seg in segments {
        let duration = Double(seg.durationSeconds)
        var sum = sums[seg.speakerId] ?? [Float](repeating: 0, count: seg.embedding.count)
        for i in 0..<min(sum.count, seg.embedding.count) {
            sum[i] += seg.embedding[i] * Float(duration)
        }
        sums[seg.speakerId] = sum
        weights[seg.speakerId, default: 0] += duration
    }
    var out: [String: (embedding: [Float], totalSeconds: Double)] = [:]
    for (label, sum) in sums {
        let weight = weights[label] ?? 1
        out[label] = (sum.map { $0 / Float(weight) }, weight)
    }
    return out
}

// Mono Float32 samples straight off disk, at the file's own sample rate —
// both tap and mic 16k wavs are already 16kHz mono by construction
// (transcribe.py's ffmpeg downsample), matching what the offline pipeline
// expects, so no resampling happens here.
func readMonoFloatSamples(_ url: URL) throws -> (samples: [Float], sampleRate: Double) {
    let file = try AVAudioFile(forReading: url)
    let format = file.processingFormat
    guard let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(file.length)) else {
        throw NSError(
            domain: "diarize", code: 1,
            userInfo: [NSLocalizedDescriptionKey: "could not allocate a read buffer for \(url.path)"])
    }
    try file.read(into: buffer)
    guard let channelData = buffer.floatChannelData?[0] else {
        throw NSError(
            domain: "diarize", code: 2,
            userInfo: [NSLocalizedDescriptionKey: "no float channel data after reading \(url.path)"])
    }
    return (Array(UnsafeBufferPointer(start: channelData, count: Int(buffer.frameLength))), format.sampleRate)
}

// Sorted, overlap-merged [start, end) intervals.
func mergeIntervals(_ intervals: [(Double, Double)]) -> [(Double, Double)] {
    guard !intervals.isEmpty else { return [] }
    let sorted = intervals.sorted { $0.0 < $1.0 }
    var merged = [sorted[0]]
    for (s, e) in sorted.dropFirst() {
        if s <= merged[merged.count - 1].1 {
            merged[merged.count - 1].1 = max(merged[merged.count - 1].1, e)
        } else {
            merged.append((s, e))
        }
    }
    return merged
}

// The complement of `intervals` within [0, duration) — the windows where
// none of `intervals` covers.
func complement(of intervals: [(Double, Double)], duration: Double) -> [(Double, Double)] {
    var gaps: [(Double, Double)] = []
    var cursor = 0.0
    for (s, e) in mergeIntervals(intervals) {
        if s > cursor { gaps.append((cursor, s)) }
        cursor = max(cursor, e)
    }
    if cursor < duration { gaps.append((cursor, duration)) }
    return gaps
}

func extractSamples(_ samples: [Float], sampleRate: Double, windows: [(Double, Double)]) -> [Float] {
    var out: [Float] = []
    for (s, e) in windows {
        let startIndex = max(0, Int(s * sampleRate))
        let endIndex = min(samples.count, Int(e * sampleRate))
        guard endIndex > startIndex else { continue }
        out.append(contentsOf: samples[startIndex..<endIndex])
    }
    return out
}

// A single embedding representing every voice found, combined rather than
// picking one (SAA-194, addition/fix 2026-09-24 #3): on audio that should
// be one speaker, any residual clustering fragmentation is blended back
// together by weighting each fragment's contribution by how much of the
// audio it actually covers, instead of gambling that the single largest
// fragment is the clean one — which is exactly what picked a wrong 715s
// mic-track cluster on 09-08 under the old "take the longest cluster" rule.
func combinedEmbedding(_ voices: [String: (embedding: [Float], totalSeconds: Double)]) -> [Float]? {
    guard let dim = voices.values.first?.embedding.count else { return nil }
    var sum = [Float](repeating: 0, count: dim)
    var weight = 0.0
    for (_, voice) in voices {
        for i in 0..<min(dim, voice.embedding.count) { sum[i] += voice.embedding[i] * Float(voice.totalSeconds) }
        weight += voice.totalSeconds
    }
    guard weight > 0 else { return nil }
    return sum.map { $0 / Float(weight) }
}

func cosineSimilarity(_ a: [Float], _ b: [Float]) -> Float {
    var dot: Float = 0
    var normA: Float = 0
    var normB: Float = 0
    for i in 0..<min(a.count, b.count) {
        dot += a[i] * b[i]
        normA += a[i] * a[i]
        normB += b[i] * b[i]
    }
    let denom = normA.squareRoot() * normB.squareRoot()
    return denom > 0 ? dot / denom : 0
}

// Subtract `others` (already sorted or not — doesn't matter) from a single
// [start, end) window, returning the pieces of it that survive.
func subtractIntervals(_ window: (Double, Double), _ others: [(Double, Double)]) -> [(Double, Double)] {
    var pieces = [window]
    for other in others {
        var next: [(Double, Double)] = []
        for (s, e) in pieces {
            let os = max(s, other.0)
            let oe = min(e, other.1)
            guard os < oe else {
                next.append((s, e))  // no overlap with this one
                continue
            }
            if s < os { next.append((s, os)) }
            if oe < e { next.append((oe, e)) }
        }
        pieces = next
    }
    return pieces
}

// Up to `ClipRules.maxClipsPerVoice` clean windows of
// `ClipRules.minClipSeconds`...`ClipRules.maxClipSeconds`
// for one voice: single-voice only (no overlap with any other surviving
// voice's segments) and no overlap with any mic-track speech at all
// (micSpeechRanges), longest clean stretch first (SAA-195).
//
// Consecutive segments of the SAME voice separated by a short gap are
// merged into one "run" first — otherwise a 2s segment right next to
// another 2.5s segment of the same voice, obviously one continuous turn,
// would each be too short to qualify alone.
func selectClips(
    ownSegments: [(Double, Double)],
    otherVoiceSegments: [(Double, Double)],
    micSpeechRanges: [(Double, Double)]
) -> [ClipRange] {
    let mergeGapSeconds = 0.5
    let sorted = ownSegments.sorted { $0.0 < $1.0 }
    var runs: [(Double, Double)] = []
    for (s, e) in sorted {
        if let last = runs.last, s - last.1 <= mergeGapSeconds {
            runs[runs.count - 1].1 = max(last.1, e)
        } else {
            runs.append((s, e))
        }
    }

    var candidates: [(clip: (Double, Double), cleanLength: Double)] = []
    for run in runs {
        for clean in subtractIntervals(run, otherVoiceSegments + micSpeechRanges) {
            let cleanLength = clean.1 - clean.0
            guard cleanLength >= ClipRules.minClipSeconds else { continue }
            let clipEnd = cleanLength > ClipRules.maxClipSeconds ? clean.0 + ClipRules.maxClipSeconds : clean.1
            candidates.append((clip: (clean.0, clipEnd), cleanLength: cleanLength))
        }
    }
    // Longest clean stretch first — ranked by the ORIGINAL clean length, not
    // the (possibly trimmed) clip length, so a 20s clean run outranks a
    // barely-4s one even though both get trimmed to at most 6s.
    candidates.sort { $0.cleanLength > $1.cleanLength }
    return candidates.prefix(ClipRules.maxClipsPerVoice).map { ClipRange(start: $0.clip.0, end: $0.clip.1) }
}

// What selectClips excludes mic time on, given this capture's host
// classification (SAA-199, 2026-09-29). hostVoiceRanges empty covers BOTH
// "no host reference could be built" and "a reference existed but no mic
// cluster reached hostClusterCosineThreshold" — the function can't tell
// those apart from its arguments alone, and doesn't need to: either way the
// answer is the same, fall back to excluding on every mic speech range
// (micSpeechRanges), the old, unrestricted behavior. That's the STRICTER
// fallback, not the looser one — an empty exclusion set would let a clip
// through with no mic-based check on it at all, worse than before this
// change, not equivalent to it. Only once at least one mic cluster clears
// the cut-off does the exclusion narrow to hostVoiceRanges alone.
func clipExclusionRanges(
    hostVoiceRanges: [ClipRange],
    micSpeechRanges: [(Double, Double)]
) -> [(Double, Double)] {
    hostVoiceRanges.isEmpty ? micSpeechRanges : hostVoiceRanges.map { ($0.start, $0.end) }
}

// No Task{}/DispatchSemaphore wrapper here — this file is literally
// main.swift, which Swift treats as an implicit async context at the top
// level (SE-0343), so `try await` works directly. An earlier version of
// this file used Task{} + semaphore.wait() to bridge into async from a
// synchronous top level; that's the wrong tool for a main.swift file
// specifically, and it deadlocked for real: semaphore.wait() blocks the
// only thread the cooperative thread pool has available, so the Task
// wrapping the actual work never got to run. Caught during SAA-194's own
// verification (fetch-models.sh hung indefinitely — near-zero CPU, no
// progress — rather than erroring or completing).
do {
    ModelHub.offlineMode = true

        let revisionMarker = modelsParentDir
            .appendingPathComponent("speaker-diarization")
            .appendingPathComponent(".fluidaudio-revision")
        let modelRevision =
            (try? String(contentsOf: revisionMarker, encoding: .utf8))?
            .trimmingCharacters(in: .whitespacesAndNewlines) ?? "unknown"

        let configuration = MLModelConfigurationUtils.defaultConfiguration(computeUnits: .all)
        let models = try await OfflineDiarizerModels.load(
            from: modelsParentDir, configuration: configuration)

        // Every parameter here is fluidaudiocli's offline-mode default
        // (ProcessCommand.swift's ParsedArgs, offline section) — this is
        // deliberately the exact configuration SAA-94 experiment C ran and
        // validated against the Fathom answer keys, not a configuration we
        // chose. No `.withSpeakers(...)` call either: no speaker-count hint,
        // same as experiment C.
        let offlineConfig = OfflineDiarizerConfig(
            clusteringThreshold: diarizationClusteringThreshold,
            Fa: 0.07,
            Fb: 0.8,
            windowDuration: 10.0,
            sampleRate: 16_000,
            segmentationStepRatio: 0.2,
            embeddingBatchSize: 32,
            embeddingExcludeOverlap: true,
            embeddingSkipStrategy: .none,
            minSegmentDuration: 1.0,
            minGapDuration: 0.1,
            exclusiveSegments: true,
            speechOnsetThreshold: 0.5,
            speechOffsetThreshold: 0.5,
            segmentationMinDurationOn: 0.0,
            segmentationMinDurationOff: 0.0,
            maxVBxIterations: 20,
            convergenceTolerance: 1e-4,
            embeddingExportPath: nil
        )
        let manager = OfflineDiarizerManager(config: offlineConfig)
        manager.initialize(models: models)

        // The mic-only mode (SAA-405 P1) shares the models and the
        // configuration above, and nothing below.
        if micOnly {
            try await runMicOnly(manager: manager, modelRevision: modelRevision)
            exit(0)
        }

        let start = Date()
        // No speaker-count hint on the tap track — SAA-194's whole point is
        // that it counts correctly unassisted (confirmed in experiment C).
        let tapResult = try await manager.process(URL(fileURLWithPath: tapPath))
        let processingTime = Date().timeIntervalSince(start)

        let tapVoices = meanEmbeddings(tapResult.segments)

        // Host reference embedding (SAA-194 §4, fixed 2026-09-24): built
        // ONLY from mic audio where the tap track has no diarized speech at
        // all — nobody on the call is talking, so anything on the mic there
        // is the host and only the host. This replaced diarizing the whole
        // mic track and taking its longest cluster, which on 09-08 picked a
        // 715s cluster out of 5 the mic track fragmented into — the mic
        // track is not reliably one clean cluster over a long call, so nor
        // was "the longest one" reliably the host.
        var hostEmbedding: [Float]? = nil
        if FileManager.default.fileExists(atPath: micPath) {
            let tapSpeechIntervals = tapResult.segments.map {
                (Double($0.startTimeSeconds), Double($0.endTimeSeconds))
            }
            let (micSamples, micSampleRate) = try readMonoFloatSamples(URL(fileURLWithPath: micPath))
            let micDuration = Double(micSamples.count) / micSampleRate
            let tapSilentWindows = complement(of: tapSpeechIntervals, duration: micDuration)
            let restrictedSamples = extractSamples(micSamples, sampleRate: micSampleRate, windows: tapSilentWindows)
            let restrictedSeconds = Double(restrictedSamples.count) / micSampleRate
            FileHandle.standardError.write(
                "diarize: host reference — \(tapSilentWindows.count) tap-silent window(s), \(String(format: "%.1f", restrictedSeconds))s of mic audio\n"
                    .data(using: .utf8)!)
            // Below this, whatever diarization says about it is noise, not a
            // usable host embedding — skip rather than guess.
            if restrictedSeconds >= 3.0 {
                let restrictedResult = try await manager.process(audio: restrictedSamples)
                let restrictedVoices = meanEmbeddings(restrictedResult.segments)
                FileHandle.standardError.write(
                    "diarize: host reference audio diarized into \(restrictedVoices.count) voice(s): "
                        .appending(restrictedVoices.map { "\($0.key)=\(String(format: "%.1f", $0.value.totalSeconds))s" }.joined(separator: ", "))
                        .appending("\n")
                        .data(using: .utf8)!)
                // Combined, not "take the longest" (see combinedEmbedding's
                // own comment) — the fix this whole block exists for.
                hostEmbedding = combinedEmbedding(restrictedVoices)
                // The member's own print (SAA-260 step 3), only with the flag.
                if let hostEmbedding {
                    writeHostPrint(HostPrintOut(
                        model: "fluidaudio-community-1", modelRevision: modelRevision,
                        seconds: restrictedSeconds, embedding: hostEmbedding))
                }
            } else {
                FileHandle.standardError.write(
                    "diarize: host reference — too little tap-silent mic audio, skipping host-echo check\n"
                        .data(using: .utf8)!)
            }
        }

        var hostEchoSourceLabel: String? = nil
        var hostEchoSimilarity: Float? = nil
        if let hostEmbedding {
            for (label, voice) in tapVoices {
                let similarity = cosineSimilarity(hostEmbedding, voice.embedding)
                FileHandle.standardError.write(
                    "diarize: host-echo check — tap voice \(label) vs host reference embedding: similarity=\(String(format: "%.3f", similarity))\n"
                        .data(using: .utf8)!)
                if similarity >= hostEchoCosineThreshold
                    && (hostEchoSimilarity == nil || similarity > hostEchoSimilarity!)
                {
                    hostEchoSourceLabel = label
                    hostEchoSimilarity = similarity
                }
            }
        }

        // Host-classified mic ranges (SAA-199, addition 2026-09-29): a full,
        // ordinary diarization of the whole mic track, same as before — but
        // now each resulting cluster's own mean embedding is kept and
        // compared against the host reference, instead of every segment
        // counting regardless of speaker. Used for two things downstream:
        // selectClips's exclusion set below (a clip is only ever colored by
        // the host's OWN voice underneath it, never by bleed, since clips
        // are cut from the tap file bleed never reaches), and SAA-199's own
        // mic-segment keep/drop filter (built downstream of this sidecar,
        // not here).
        //
        // Every cluster's score is logged when a host reference exists —
        // this is the whole measurement the threshold above was calibrated
        // against, and the next capture that needs recalibrating it depends
        // on having this trail.
        //
        // No host reference at all (hostEmbedding nil) means nothing CAN be
        // classified host — hostVoiceRanges (what the sidecar reports)
        // stays empty, absent evidence claims nothing. But clip selection
        // must not get looser just because the reference couldn't be built:
        // micSpeechRanges (the old, unfiltered "was anyone on mic at all"
        // list) is still computed every time and is what selectClips falls
        // back to excluding on whenever there's no host reference to narrow
        // it with — the same behavior this file had before this change.
        var micSpeechRanges: [(Double, Double)] = []
        var hostVoiceRanges: [ClipRange] = []
        if FileManager.default.fileExists(atPath: micPath) {
            let micResult = try await manager.process(URL(fileURLWithPath: micPath))
            micSpeechRanges = micResult.segments.map { (Double($0.startTimeSeconds), Double($0.endTimeSeconds)) }

            if let hostEmbedding {
                let micClusters = meanEmbeddings(micResult.segments)
                var segmentsByMicLabel: [String: [(Double, Double)]] = [:]
                for seg in micResult.segments {
                    segmentsByMicLabel[seg.speakerId, default: []].append(
                        (Double(seg.startTimeSeconds), Double(seg.endTimeSeconds)))
                }
                for (label, cluster) in micClusters {
                    let similarity = cosineSimilarity(hostEmbedding, cluster.embedding)
                    let isHost = similarity >= hostClusterCosineThreshold
                    FileHandle.standardError.write(
                        ("diarize: mic cluster \(label) — \(String(format: "%.1f", cluster.totalSeconds))s, " +
                            "similarity_to_host=\(String(format: "%.3f", similarity)), " +
                            "\(isHost ? "HOST" : "not-host")\n").data(using: .utf8)!)
                    if isHost {
                        for (s, e) in segmentsByMicLabel[label] ?? [] {
                            hostVoiceRanges.append(ClipRange(start: s, end: e))
                        }
                    }
                }
                hostVoiceRanges.sort { $0.start < $1.start }
                FileHandle.standardError.write(
                    ("diarize: host-classified mic ranges — \(hostVoiceRanges.count) segment(s), " +
                        "cut-off=\(hostClusterCosineThreshold)\n").data(using: .utf8)!)
            } else {
                FileHandle.standardError.write(
                    ("diarize: no host reference — no mic cluster classified as host; all mic speech will be " +
                        "dropped from the named transcript, and clip selection falls back to excluding on all " +
                        "mic speech (unchanged from before this change)\n").data(using: .utf8)!)
            }
        }
        // See clipExclusionRanges's own comment for what this falls back to
        // and why. Covered by `diarize --check-clip-exclusion`.
        let micRangesToExcludeFromClips = clipExclusionRanges(
            hostVoiceRanges: hostVoiceRanges, micSpeechRanges: micSpeechRanges)

        // A voice is excluded — folded back onto `them`, no Voice N of its
        // own — when it's the host echo, or when it falls under
        // minimumVoiceSeconds regardless of host-echo status. Both are
        // logged the same way: the distinction that matters downstream is
        // "real voice" vs "not," not which rule excluded it.
        var excludedReasons: [String: String] = [:]
        if let hostEchoSourceLabel {
            excludedReasons[hostEchoSourceLabel] = "host echo (similarity \(String(format: "%.3f", hostEchoSimilarity ?? 0)))"
        }
        for (label, voice) in tapVoices where voice.totalSeconds < minimumVoiceSeconds && excludedReasons[label] == nil {
            excludedReasons[label] = "under minimumVoiceSeconds (\(String(format: "%.1f", voice.totalSeconds))s < \(minimumVoiceSeconds)s)"
        }
        for (label, reason) in excludedReasons {
            FileHandle.standardError.write(
                "diarize: voice \(label) excluded — \(reason); its segments stay on `them`\n".data(using: .utf8)!)
        }

        // Stable, deterministic voiceIndex assignment (sorted by FluidAudio's
        // own label) for every surviving (non-excluded) voice.
        let survivingLabels = tapVoices.keys.filter { excludedReasons[$0] == nil }.sorted()
        var indexByLabel: [String: Int] = [:]
        for (i, label) in survivingLabels.enumerated() { indexByLabel[label] = i + 1 }

        var segmentsByLabel: [String: [(Double, Double)]] = [:]
        for seg in tapResult.segments {
            segmentsByLabel[seg.speakerId, default: []].append(
                (Double(seg.startTimeSeconds), Double(seg.endTimeSeconds)))
        }

        let voicesOut: [VoiceOut] = survivingLabels.map { label in
            let voice = tapVoices[label]!
            let ownSegments = segmentsByLabel[label] ?? []
            let otherSegments = survivingLabels
                .filter { $0 != label }
                .flatMap { segmentsByLabel[$0] ?? [] }
            let clipRanges = selectClips(
                ownSegments: ownSegments, otherVoiceSegments: otherSegments,
                micSpeechRanges: micRangesToExcludeFromClips)
            FileHandle.standardError.write(
                "diarize: voice \(label) — \(clipRanges.count) clip(s) selected for naming\n".data(using: .utf8)!)
            return VoiceOut(
                voiceIndex: indexByLabel[label]!, sourceLabel: label,
                totalSeconds: voice.totalSeconds,
                embedding: keepsVoiceEmbeddings(ProcessInfo.processInfo.environment) ? voice.embedding : nil,
                clipRanges: clipRanges)
        }
        // Every diarized segment is emitted, including excluded voices' —
        // with voiceIndex nil for those, so the caller can tell "diarized
        // but excluded, leave on them" apart from "no diarized coverage at
        // all here" (a true gap, eligible for its own nearest-voice
        // fallback). See SegmentOut's own comment.
        let segmentsOut: [SegmentOut] = tapResult.segments.map { seg in
            SegmentOut(
                start: Double(seg.startTimeSeconds), end: Double(seg.endTimeSeconds),
                voiceIndex: indexByLabel[seg.speakerId])
        }

        writeSidecar(
            DiarizeSidecar(
                model: "fluidaudio-community-1",
                modelRevision: modelRevision,
                clusteringThreshold: diarizationClusteringThreshold,
                hostEchoThreshold: hostEchoCosineThreshold,
                hostClusterThreshold: hostClusterCosineThreshold,
                processingTimeSeconds: processingTime,
                voices: voicesOut,
                segments: segmentsOut,
                hostEchoSourceLabel: hostEchoSourceLabel,
                hostEchoSimilarity: hostEchoSimilarity,
                hostVoiceRanges: hostVoiceRanges,
                error: nil
            ))
} catch {
    fail("\(error)")
}
