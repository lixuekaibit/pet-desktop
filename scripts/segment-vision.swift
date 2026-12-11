import Foundation
import Vision
import CoreImage
import AppKit

guard CommandLine.arguments.count >= 3 else {
    fputs("Usage: swift segment-vision.swift <input> <output.png>\n", stderr)
    exit(1)
}

let inputPath = CommandLine.arguments[1]
let outputPath = CommandLine.arguments[2]
let inputURL = URL(fileURLWithPath: inputPath)

guard let ciImage = CIImage(contentsOf: inputURL) else {
    fputs("Failed to load input image\n", stderr)
    exit(1)
}

let request = VNGenerateForegroundInstanceMaskRequest()
let handler = VNImageRequestHandler(ciImage: ciImage, options: [:])

do {
    try handler.perform([request])
    guard let result = request.results?.first else {
        fputs("No foreground mask found\n", stderr)
        exit(1)
    }

    let maskBuffer = try result.generateScaledMaskForImage(forInstances: result.allInstances, from: handler)
    let maskCI = CIImage(cvPixelBuffer: maskBuffer)

    let filter = CIFilter(name: "CIBlendWithMask")!
    filter.setValue(ciImage, forKey: kCIInputImageKey)
    filter.setValue(CIImage.empty(), forKey: kCIInputBackgroundImageKey)
    filter.setValue(maskCI, forKey: kCIInputMaskImageKey)

    guard let outputCI = filter.outputImage else {
        fputs("Blend failed\n", stderr)
        exit(1)
    }

    let context = CIContext()
    guard let cgImage = context.createCGImage(outputCI, from: ciImage.extent) else {
        fputs("CGImage creation failed\n", stderr)
        exit(1)
    }

    let rep = NSBitmapImageRep(cgImage: cgImage)
    guard let pngData = rep.representation(using: .png, properties: [:]) else {
        fputs("PNG encoding failed\n", stderr)
        exit(1)
    }
    try pngData.write(to: URL(fileURLWithPath: outputPath))
    print("Segmented successfully: \(outputPath)")
} catch {
    fputs("Vision error: \(error)\n", stderr)
    exit(1)
}
