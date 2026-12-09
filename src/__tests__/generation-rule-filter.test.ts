/**
 * computeGenerationRows() (src/lib/generation-queue.ts) is what powers both
 * the real enqueue and the Creatives page's "Will generate: N jobs" preview.
 * This verifies the rule-filtering behavior added so a product with no
 * matching active rule produces zero rows here — instead of a job that gets
 * created and then immediately marked 'skipped' at processing time, which is
 * why the preview count used to stay the same no matter how narrow a rule was.
 *
 * getActiveTemplateRules is mocked (it builds its own Supabase admin client
 * internally, bypassing whatever client this test passes in) while the real
 * resolveTemplateFromRules/evaluateCondition run unmocked, so the test
 * exercises the actual rule-matching logic, not a stand-in for it.
 */
import type { SupabaseClient } from '@supabase/supabase-js'

jest.mock('@/lib/template-resolver', () => {
  const actual = jest.requireActual('@/lib/template-resolver')
  return { ...actual, getActiveTemplateRules: jest.fn() }
})

import { computeGenerationRows } from '@/lib/generation-queue'
import { getActiveTemplateRules, type TemplateRule } from '@/lib/template-resolver'

const mockGetActiveTemplateRules = getActiveTemplateRules as jest.MockedFunction<typeof getActiveTemplateRules>

const CHEAP_PRODUCT = { id: 'prod-cheap', tags: [], vendor: null, product_type: null, price: 50, compare_at_price: null }
const PRICEY_PRODUCT = { id: 'prod-pricey', tags: [], vendor: null, product_type: null, price: 200, compare_at_price: null }

function makeMockSupabase(opts: {
  variants: Array<{ id: string; product_id: string; shopify_variant_id: string; is_sold_out: boolean }>
  products: Array<typeof CHEAP_PRODUCT>
  images: Array<{ id: string; product_id: string; position: number; is_primary: boolean; variant_ids: string[] }>
}): SupabaseClient {
  const dataByTable: Record<string, unknown[]> = {
    product_variants: opts.variants,
    products: opts.products,
    product_images: opts.images,
  }

  function builder(table: string) {
    const chain: any = {
      select: () => chain,
      in: () => chain,
      eq: () => chain,
      order: () => chain,
      // Every query in computeGenerationRows' fetch helpers terminates on
      // .range() — one page is enough since these fixtures are tiny.
      range: () => Promise.resolve({ data: dataByTable[table] ?? [], error: null }),
    }
    return chain
  }

  return { from: (table: string) => builder(table) } as unknown as SupabaseClient
}

function rule(overrides: Partial<TemplateRule> = {}): TemplateRule {
  return {
    id: 'rule-1',
    template_id: 'tmpl-1',
    priority: 0,
    conditions: [{ field: 'price_max', operator: 'less_than', value: '100' }],
    condition_mode: 'all',
    ...overrides,
  }
}

describe('computeGenerationRows rule filtering', () => {
  beforeEach(() => mockGetActiveTemplateRules.mockReset())

  test('only generates rows for products a rule actually matches', async () => {
    mockGetActiveTemplateRules.mockResolvedValue([rule()])

    const supabase = makeMockSupabase({
      variants: [
        { id: 'var-cheap', product_id: 'prod-cheap', shopify_variant_id: 'sv-cheap', is_sold_out: false },
        { id: 'var-pricey', product_id: 'prod-pricey', shopify_variant_id: 'sv-pricey', is_sold_out: false },
      ],
      products: [CHEAP_PRODUCT, PRICEY_PRODUCT],
      images: [
        { id: 'img-cheap', product_id: 'prod-cheap', position: 0, is_primary: true, variant_ids: ['sv-cheap'] },
        { id: 'img-pricey', product_id: 'prod-pricey', position: 0, is_primary: true, variant_ids: ['sv-pricey'] },
      ],
    })

    const rows = await computeGenerationRows(
      { storeId: 'store-1', productIds: ['prod-cheap', 'prod-pricey'] },
      supabase
    )

    expect(rows.map(r => r.product_id)).toEqual(['prod-cheap'])
  })

  test('an "all_products" rule still matches every product', async () => {
    mockGetActiveTemplateRules.mockResolvedValue([
      rule({ conditions: [{ field: 'all_products', operator: 'is', value: '' }] }),
    ])

    const supabase = makeMockSupabase({
      variants: [
        { id: 'var-cheap', product_id: 'prod-cheap', shopify_variant_id: 'sv-cheap', is_sold_out: false },
        { id: 'var-pricey', product_id: 'prod-pricey', shopify_variant_id: 'sv-pricey', is_sold_out: false },
      ],
      products: [CHEAP_PRODUCT, PRICEY_PRODUCT],
      images: [
        { id: 'img-cheap', product_id: 'prod-cheap', position: 0, is_primary: true, variant_ids: ['sv-cheap'] },
        { id: 'img-pricey', product_id: 'prod-pricey', position: 0, is_primary: true, variant_ids: ['sv-pricey'] },
      ],
    })

    const rows = await computeGenerationRows(
      { storeId: 'store-1', productIds: ['prod-cheap', 'prod-pricey'] },
      supabase
    )

    expect(rows.map(r => r.product_id).sort()).toEqual(['prod-cheap', 'prod-pricey'])
  })

  test('no active rules means no rows at all', async () => {
    mockGetActiveTemplateRules.mockResolvedValue([])

    const supabase = makeMockSupabase({
      variants: [{ id: 'var-cheap', product_id: 'prod-cheap', shopify_variant_id: 'sv-cheap', is_sold_out: false }],
      products: [CHEAP_PRODUCT],
      images: [{ id: 'img-cheap', product_id: 'prod-cheap', position: 0, is_primary: true, variant_ids: ['sv-cheap'] }],
    })

    const rows = await computeGenerationRows(
      { storeId: 'store-1', productIds: ['prod-cheap'] },
      supabase
    )

    expect(rows).toEqual([])
  })
})
