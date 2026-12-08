import { shopifyThumbnailUrl } from '@/lib/shopify-image'

describe('shopifyThumbnailUrl', () => {
  it('adds a width param to a Shopify CDN url', () => {
    const result = shopifyThumbnailUrl('https://cdn.shopify.com/s/files/1/0001/products/shirt.jpg', 80)
    expect(result).toBe('https://cdn.shopify.com/s/files/1/0001/products/shirt.jpg?width=80')
  })

  it('overwrites an existing width param rather than duplicating it', () => {
    const result = shopifyThumbnailUrl('https://cdn.shopify.com/s/files/1/0001/products/shirt.jpg?width=2000&v=1', 80)
    expect(result).toBe('https://cdn.shopify.com/s/files/1/0001/products/shirt.jpg?width=80&v=1')
  })

  it('leaves a non-Shopify url unchanged', () => {
    const src = 'https://res.cloudinary.com/demo/image/upload/v1/shirt.jpg'
    expect(shopifyThumbnailUrl(src, 80)).toBe(src)
  })

  it('leaves an unparseable url unchanged', () => {
    expect(shopifyThumbnailUrl('not-a-url', 80)).toBe('not-a-url')
  })
})
