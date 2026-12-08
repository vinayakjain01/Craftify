/**
 * Requests a Shopify-CDN-resized derivative instead of the original file.
 *
 * Shopify's CDN (cdn.shopify.com) generates and caches a resized copy on the
 * fly when a `width` query param is present — product photos are routinely
 * several thousand pixels wide, so a 40px table thumbnail downloading the
 * original was transferring 50-100x more bytes than it rendered. A src that
 * isn't Shopify-hosted, or isn't a valid URL, is returned unchanged.
 */
export function shopifyThumbnailUrl(src: string, width: number): string {
  let url: URL
  try {
    url = new URL(src)
  } catch {
    return src
  }
  if (!/(^|\.)cdn\.shopify(cloud)?\.com$/.test(url.hostname)) return src
  url.searchParams.set('width', String(width))
  return url.toString()
}
