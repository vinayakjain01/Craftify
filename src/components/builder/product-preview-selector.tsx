'use client'

import { useEffect, useState } from 'react'
import { useBuilderStore, PreviewProduct } from '@/stores/builder-store'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Eye, EyeOff, Search } from 'lucide-react'
import { shopifyThumbnailUrl } from '@/lib/shopify-image'
import { shopifyFetch } from '@/lib/shopify-token'

interface Product {
  id: string
  title: string
  price: number
  compare_at_price: number | null
  vendor: string | null
  product_type: string | null
  product_images: { src: string; is_primary: boolean }[]
}

interface Props {
  products: Product[]
  storeId?: string | null
}

export function ProductPreviewSelector({ products, storeId }: Props) {
  const { previewProduct, setPreviewProduct } = useBuilderStore()
  const [search, setSearch] = useState('')
  const [open, setOpen] = useState(false)
  const [searchResults, setSearchResults] = useState<Product[] | null>(null)
  const [searching, setSearching] = useState(false)

  // The `products` prop is only the 100 most-recently-updated in-stock
  // products (see the edit page's server-side fetch) — fine as a default,
  // but a catalog bigger than that, or one where those 100 happen to skew
  // toward a different category, could make a real in-stock product
  // unreachable by typing its name. Past 2 characters, search the store's
  // ENTIRE in-stock catalog instead of just filtering this preloaded page.
  useEffect(() => {
    if (!storeId || search.trim().length < 2) {
      setSearchResults(null)
      return
    }
    let cancelled = false
    setSearching(true)
    const timer = setTimeout(() => {
      shopifyFetch(`/api/products/preview-search?storeId=${storeId}&q=${encodeURIComponent(search.trim())}`)
        .then(res => res.json())
        .then(data => { if (!cancelled) setSearchResults(Array.isArray(data.products) ? data.products : []) })
        .catch(() => { if (!cancelled) setSearchResults([]) })
        .finally(() => { if (!cancelled) setSearching(false) })
    }, 300)
    return () => { cancelled = true; clearTimeout(timer) }
  }, [search, storeId])

  const filtered = searchResults ?? products.filter(p =>
    p.title.toLowerCase().includes(search.toLowerCase())
  )

  function selectProduct(p: Product) {
    const primaryImage = p.product_images?.find(i => i.is_primary) || p.product_images?.[0]
    const preview: PreviewProduct = {
      title: p.title,
      price: p.price,
      compare_at_price: p.compare_at_price,
      vendor: p.vendor,
      product_type: p.product_type,
      imageUrl: primaryImage?.src || null,
    }
    setPreviewProduct(preview)
    setOpen(false)
  }

  function clearPreview() {
    setPreviewProduct(null)
  }

  return (
    <div className="relative">
      <div className="flex items-center gap-1.5 px-3 py-2 border-b">
        <Button
          variant="ghost"
          size="sm"
          className="h-7 text-xs gap-1.5 flex-1 justify-start text-muted-foreground"
          onClick={() => setOpen(!open)}
        >
          <Eye className="h-3.5 w-3.5" />
          {previewProduct ? (
            <span className="truncate max-w-[120px]">{previewProduct.title}</span>
          ) : (
            'Preview with product'
          )}
        </Button>
        {previewProduct && (
          <Button variant="ghost" size="icon" className="h-7 w-7" onClick={clearPreview}>
            <EyeOff className="h-3 w-3" />
          </Button>
        )}
      </div>

      {open && (
        <div className="absolute left-0 right-0 top-full z-50 bg-card border-b border-x rounded-b-lg shadow-lg max-h-64 overflow-hidden flex flex-col">
          <div className="p-2 border-b">
            <div className="relative">
              <Search className="absolute left-2 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-muted-foreground" />
              <Input
                value={search}
                onChange={e => setSearch(e.target.value)}
                placeholder="Search products…"
                className="h-7 pl-7 text-xs"
                autoFocus
              />
            </div>
          </div>
          <div className="overflow-y-auto flex-1">
            {searching && (
              <p className="text-xs text-muted-foreground text-center py-4">Searching…</p>
            )}
            {!searching && filtered.length === 0 && (
              <p className="text-xs text-muted-foreground text-center py-4">No products found</p>
            )}
            {!searching && filtered.slice(0, 50).map(p => {
              const img = p.product_images?.find(i => i.is_primary) || p.product_images?.[0]
              return (
                <button
                  key={p.id}
                  className="w-full flex items-center gap-2 px-3 py-2 hover:bg-muted text-left transition-colors"
                  onClick={() => selectProduct(p)}
                >
                  <div className="w-8 h-8 rounded bg-muted overflow-hidden flex-shrink-0">
                    {img && (
                      <img
                        src={shopifyThumbnailUrl(img.src, 64)}
                        alt=""
                        className="w-full h-full object-cover"
                        loading="lazy"
                        decoding="async"
                      />
                    )}
                  </div>
                  <div className="min-w-0">
                    <p className="text-xs font-medium truncate">{p.title}</p>
                    <p className="text-xs text-muted-foreground">
                      ₹{Number(p.price).toLocaleString('en-IN')}
                    </p>
                  </div>
                </button>
              )
            })}
          </div>
        </div>
      )}
    </div>
  )
}