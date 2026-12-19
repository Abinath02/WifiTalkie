// Photos before they are sent (ADR-044): turned upright, scaled down and written again as JPEG.
// Writing only the pixels drops every metadata tag, the GPS position included.
#if canImport(ImageIO)
  import CoreGraphics
  import Foundation
  import ImageIO

  public enum PhotoScaler {
    public struct Photo {
      public var jpeg: [UInt8]
      public var width: Int
      public var height: Int
    }

    public enum Failure: String, Error {
      case openFailed = "OPEN_FAILED"
      case notAnImage = "NOT_AN_IMAGE"
      case decodeFailed = "DECODE_FAILED"
    }

    public static func jpeg(of url: URL, maxEdge: Int, quality: Int) -> Result<Photo, Failure> {
      guard FileManager.default.isReadableFile(atPath: url.path),
        let source = CGImageSourceCreateWithURL(url as CFURL, nil)
      else { return .failure(.openFailed) }
      guard CGImageSourceGetCount(source) > 0, CGImageSourceCopyPropertiesAtIndex(source, 0, nil) != nil else {
        return .failure(.notAnImage)
      }
      // ImageIO decodes at the reduced size, so a 48 MP photo never sits in memory whole.
      let options: [CFString: Any] = [
        kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceCreateThumbnailWithTransform: true,
        kCGImageSourceThumbnailMaxPixelSize: maxEdge,
      ]
      guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary),
        let opaque = flatten(image)
      else { return .failure(.decodeFailed) }
      let data = NSMutableData()
      guard let to = CGImageDestinationCreateWithData(data, "public.jpeg" as CFString, 1, nil) else {
        return .failure(.decodeFailed)
      }
      let how: [CFString: Any] = [kCGImageDestinationLossyCompressionQuality: Double(quality) / 100]
      CGImageDestinationAddImage(to, opaque, how as CFDictionary)
      guard CGImageDestinationFinalize(to) else { return .failure(.decodeFailed) }
      return .success(Photo(jpeg: [UInt8](data as Data), width: opaque.width, height: opaque.height))
    }

    /// Onto white in sRGB: JPEG has no transparency, and not every app honours other colour spaces.
    private static func flatten(_ image: CGImage) -> CGImage? {
      guard let space = CGColorSpace(name: CGColorSpace.sRGB),
        let c = CGContext(
          data: nil, width: image.width, height: image.height, bitsPerComponent: 8, bytesPerRow: 0, space: space,
          bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)
      else { return nil }
      let all = CGRect(x: 0, y: 0, width: image.width, height: image.height)
      c.setFillColor(red: 1, green: 1, blue: 1, alpha: 1)
      c.fill(all)
      c.draw(image, in: all)
      return c.makeImage()
    }
  }
#endif
