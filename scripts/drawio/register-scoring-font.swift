import CoreText
import Foundation

let fontURL = URL(fileURLWithPath: CommandLine.arguments[1]).resolvingSymlinksInPath()
let fontName = "NotoSansCJKjp-Regular"

if CommandLine.arguments.contains("--register") {
    var failure: Unmanaged<CFError>?
    if !CTFontManagerRegisterFontsForURL(fontURL as CFURL, .persistent, &failure) {
        if let error = failure?.takeRetainedValue() {
            FileHandle.standardError.write(Data("\(error)\n".utf8))
        }
    }
}

let font = CTFontCreateWithName(fontName as CFString, 12, nil)
guard CTFontCopyPostScriptName(font) as String == fontName,
      let selectedURL = CTFontCopyAttribute(font, kCTFontURLAttribute) as? URL,
      selectedURL.resolvingSymlinksInPath() == fontURL else {
    FileHandle.standardError.write(Data("The pinned Japanese scoring font is unavailable to Core Text\n".utf8))
    exit(1)
}
print("Core Text selected \(fontName)")
