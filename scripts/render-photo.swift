import Foundation
import ImageIO
import CoreGraphics
import UniformTypeIdentifiers

// ImageIO develops the captured source at full resolution. The live-view frame
// is used only to bring its sRGB input distribution into the same domain before
// applying the exact RGB lookup tables saved from the preview.
struct RenderConfiguration: Decodable {
    struct Channels: Decodable { let r: [UInt8]; let g: [UInt8]; let b: [UInt8] }
    let invert: Bool
    let curveEnabled: Bool
    let curveMode: String
    let hasPhotoEffects: Bool
    let lut: Channels
    let quality: Double
}

enum RenderError: Error, CustomStringConvertible {
    case message(String)
    var description: String {
        switch self { case .message(let value): return value }
    }
}

func histogramMatchMaps(source: UnsafeMutablePointer<UInt8>, sourceWidth: Int, sourceHeight: Int,
                        referenceImage: CGImage) throws -> [[UInt8]] {
    let maximumReferenceDimension = 1024
    let referenceScale = min(1, Double(maximumReferenceDimension) / Double(max(referenceImage.width, referenceImage.height)))
    let referenceWidth = max(1, Int((Double(referenceImage.width) * referenceScale).rounded()))
    let referenceHeight = max(1, Int((Double(referenceImage.height) * referenceScale).rounded()))
    guard let colorSpace = CGColorSpace(name: CGColorSpace.sRGB),
          let context = CGContext(data: nil, width: referenceWidth, height: referenceHeight,
                                  bitsPerComponent: 8, bytesPerRow: referenceWidth * 4,
                                  space: colorSpace,
                                  bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.noneSkipLast.rawValue
                                    | CGBitmapInfo.byteOrder32Big.rawValue).rawValue),
          let referenceBuffer = context.data else {
        throw RenderError.message("Could not allocate the live-view color matching buffer")
    }
    context.interpolationQuality = .high
    context.draw(referenceImage, in: CGRect(x: 0, y: 0, width: referenceWidth, height: referenceHeight))
    let reference = referenceBuffer.assumingMemoryBound(to: UInt8.self)
    var sourceHistograms = Array(repeating: Array(repeating: 0, count: 256), count: 3)
    var referenceHistograms = Array(repeating: Array(repeating: 0, count: 256), count: 3)
    let sourceCount = sourceWidth * sourceHeight
    let referenceCount = referenceWidth * referenceHeight
    for pixel in 0..<sourceCount {
        let offset = pixel * 4
        for channel in 0..<3 { sourceHistograms[channel][Int(source[offset + channel])] += 1 }
    }
    for pixel in 0..<referenceCount {
        let offset = pixel * 4
        for channel in 0..<3 { referenceHistograms[channel][Int(reference[offset + channel])] += 1 }
    }
    var maps = [[UInt8]]()
    for channel in 0..<3 {
        var map = [UInt8](repeating: 0, count: 256)
        var sourceCumulative = 0
        var referenceCumulative = referenceHistograms[channel][0]
        var referenceValue = 0
        for sourceValue in 0..<256 {
            sourceCumulative += sourceHistograms[channel][sourceValue]
            let sourceRank = Double(sourceCumulative) / Double(sourceCount)
            while referenceValue < 255 && Double(referenceCumulative) / Double(referenceCount) < sourceRank {
                referenceValue += 1
                referenceCumulative += referenceHistograms[channel][referenceValue]
            }
            map[sourceValue] = UInt8(referenceValue)
        }
        maps.append(map)
    }
    return maps
}

func renderPhoto() throws {
    let args = CommandLine.arguments
    guard args.count == 4 || args.count == 5 else {
        throw RenderError.message("Expected source image, processing JSON, output JPEG and optional preview reference paths")
    }
    let sourceURL = URL(fileURLWithPath: args[1])
    let settingsURL = URL(fileURLWithPath: args[2])
    let outputURL = URL(fileURLWithPath: args[3])
    let config = try JSONDecoder().decode(RenderConfiguration.self, from: Data(contentsOf: settingsURL))
    guard config.lut.r.count == 256 && config.lut.g.count == 256 && config.lut.b.count == 256 else {
        throw RenderError.message("Each color channel needs a 256-entry curve")
    }
    if config.curveMode == "luminance" && !(config.lut.r == config.lut.g && config.lut.g == config.lut.b) {
        throw RenderError.message("RGB-synchronized curve must use one shared lookup table")
    }
    guard let source = CGImageSourceCreateWithURL(sourceURL as CFURL, nil) else {
        throw RenderError.message("macOS ImageIO could not open the captured image")
    }
    // CGImageSourceCreateImageAtIndex performs full RAW development. The
    // thumbnail API is deliberately avoided. It leaves EXIF orientation as
    // metadata, so pixel data is not rotated here or rotated a second time.
    let decodeOptions = [kCGImageSourceShouldCache: true] as CFDictionary
    guard let image = CGImageSourceCreateImageAtIndex(source, 0, decodeOptions) else {
        throw RenderError.message("macOS ImageIO could not decode the captured image format")
    }
    let width = image.width
    let height = image.height
    guard width > 0 && height > 0 && width <= 40000 && height <= 40000 && width * height <= 250_000_000 else {
        throw RenderError.message("Captured image dimensions are outside the supported range")
    }
    guard let colorSpace = CGColorSpace(name: CGColorSpace.sRGB) else {
        throw RenderError.message("Could not create the sRGB output color space")
    }
    let bitmapInfo = CGBitmapInfo(rawValue: CGImageAlphaInfo.noneSkipLast.rawValue | CGBitmapInfo.byteOrder32Big.rawValue)
    guard let context = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8,
                                  bytesPerRow: width * 4, space: colorSpace, bitmapInfo: bitmapInfo.rawValue),
          let buffer = context.data else {
        throw RenderError.message("Could not allocate full-resolution image memory")
    }
    context.setFillColor(red: 1, green: 1, blue: 1, alpha: 1)
    context.fill(CGRect(x: 0, y: 0, width: width, height: height))
    context.interpolationQuality = .high
    context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
    let pixels = buffer.assumingMemoryBound(to: UInt8.self)

    var matchMaps: [[UInt8]]?
    if config.hasPhotoEffects && args.count == 5 {
        let referenceURL = URL(fileURLWithPath: args[4])
        if let referenceSource = CGImageSourceCreateWithURL(referenceURL as CFURL, nil),
           let referenceImage = CGImageSourceCreateImageAtIndex(referenceSource, 0, decodeOptions) {
            matchMaps = try histogramMatchMaps(source: pixels, sourceWidth: width, sourceHeight: height,
                                               referenceImage: referenceImage)
        }
    }
    for pixel in 0..<(width * height) {
        let offset = pixel * 4
        var r = pixels[offset]
        var g = pixels[offset + 1]
        var b = pixels[offset + 2]
        // Match the RAW developer's input distribution to the camera's live
        // JPEG rendering, then apply the same inversion and saved curve LUT.
        if let matchMaps {
            r = matchMaps[0][Int(r)]
            g = matchMaps[1][Int(g)]
            b = matchMaps[2][Int(b)]
        }
        if config.invert { r = 255 - r; g = 255 - g; b = 255 - b }
        if config.curveEnabled {
            // Luminance mode stores one shared LUT in all three channels.
            // Applying it independently to R, G and B keeps the channels synchronized.
            r = config.lut.r[Int(r)]; g = config.lut.g[Int(g)]; b = config.lut.b[Int(b)]
        }
        pixels[offset] = r
        pixels[offset + 1] = g
        pixels[offset + 2] = b
    }
    guard let processed = context.makeImage() else { throw RenderError.message("Could not create the processed image") }
    guard let destination = CGImageDestinationCreateWithURL(outputURL as CFURL, UTType.jpeg.identifier as CFString, 1, nil) else {
        throw RenderError.message("Could not create the processed JPEG file")
    }

    // ImageIO copies supported EXIF, TIFF, GPS and camera metadata on a
    // best-effort basis. We preserve orientation metadata without rotating
    // pixels, and replace source color metadata because pixels are now sRGB.
    var properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [String: Any] ?? [:]
    let orientation = (properties[kCGImagePropertyOrientation as String] as? NSNumber)?.intValue ?? 1
    properties[kCGImageDestinationLossyCompressionQuality as String] = min(1, max(0, config.quality))
    properties[kCGImagePropertyOrientation as String] = orientation
    properties[kCGImagePropertyPixelWidth as String] = width
    properties[kCGImagePropertyPixelHeight as String] = height
    properties[kCGImagePropertyDepth as String] = 8
    properties[kCGImagePropertyColorModel as String] = kCGImagePropertyColorModelRGB
    properties[kCGImagePropertyHasAlpha as String] = false
    properties[kCGImagePropertyProfileName as String] = "sRGB IEC61966-2.1"
    var exif = properties[kCGImagePropertyExifDictionary as String] as? [String: Any] ?? [:]
    exif[kCGImagePropertyExifColorSpace as String] = 1
    exif[kCGImagePropertyExifPixelXDimension as String] = width
    exif[kCGImagePropertyExifPixelYDimension as String] = height
    properties[kCGImagePropertyExifDictionary as String] = exif
    var tiff = properties[kCGImagePropertyTIFFDictionary as String] as? [String: Any] ?? [:]
    tiff[kCGImagePropertyTIFFOrientation as String] = orientation
    properties[kCGImagePropertyTIFFDictionary as String] = tiff
    CGImageDestinationAddImage(destination, processed, properties as CFDictionary)
    guard CGImageDestinationFinalize(destination) else { throw RenderError.message("ImageIO could not finish writing the processed JPEG") }
    let result: [String: Any] = [
        "width": width, "height": height, "orientation": orientation,
        "sourceBitsPerComponent": image.bitsPerComponent, "bitsPerComponent": 8,
        "format": "JPEG", "colorSpace": "sRGB", "quality": config.quality,
        "previewHistogramMatched": matchMaps != nil,
    ]
    let data = try JSONSerialization.data(withJSONObject: result, options: [.sortedKeys])
    print(String(decoding: data, as: UTF8.self))
}

do { try renderPhoto() }
catch {
    fputs("Photo processing failed: \(error)\n", stderr)
    exit(1)
}
