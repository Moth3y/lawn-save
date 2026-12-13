// Netlify Serverless Function: /.netlify/functions/prices
// Tries direct retailer pages first, then falls back to UK search snippets (DuckDuckGo HTML)
// so Cloudflare / bot walls on The Range & Homebase don't block price extraction.

const TARGETS = {
  aerator: {
    url: 'https://www.therange.co.uk/garden/garden-tools-and-gardening-equipment/rakes-hoes-and-cultivators/hardys-hollow-tine-lawn-aerator-5-tine-lawn-corer-for-garden-soil',
    searchQuery: 'site:therange.co.uk "Hardys" "Hollow Tine Lawn Aerator" £',
    minPrice: 12,
    maxPrice: 40,
    source: 'The Range'
  },
  rake: {
    url: 'https://www.therange.co.uk/garden/garden-tools-and-gardening-equipment/rakes-hoes-and-cultivators/jvl-outdoor-garden-lawn-leaf-rake-with-spring-tines',
    searchQuery: 'site:therange.co.uk "Lawn" "Rake" spring tines £',
    minPrice: 8,
    maxPrice: 30,
    source: 'The Range'
  },
  seed: {
    url: 'https://www.therange.co.uk/garden/seeds-bulbs-and-propagation/seeds/grass-seeds/evergreen-fast-grass-lawn-seed-1-68kg',
    searchQuery: 'site:therange.co.uk "EverGreen Fast Grass" 1.68kg £',
    minPrice: 10,
    maxPrice: 30,
    source: 'The Range'
  },
  soil: {
    url: 'https://www.homebase.co.uk/en-uk/homebase-peat-free-top-soil-20l/p/8438647',
    searchQuery: 'site:homebase.co.uk "Peat Free Top Soil" 20L £',
    minPrice: 2.5,
    maxPrice: 10,
    source: 'Homebase'
  }
};

function extractPriceFromHtml(html, minPrice, maxPrice) {
  // 1. JSON-LD Product Offer price
  const jsonLdMatches = html.match(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi) || [];
  for (const block of jsonLdMatches) {
    const clean = block.replace(/<script[^>]*>|<\/script>/gi, '').trim();
    try {
      const parsed = JSON.parse(clean);
      const items = Array.isArray(parsed) ? parsed : [parsed];
      for (const obj of items) {
        const offers = obj.offers ? (Array.isArray(obj.offers) ? obj.offers : [obj.offers]) : [];
        for (const offer of offers) {
          const val = parseFloat(offer.price ?? offer.lowPrice);
          if (!isNaN(val) && val >= minPrice && val <= maxPrice) return val;
        }
      }
    } catch (_) {}
  }

  // 2. OpenGraph / Product meta price tags
  const metaMatch = html.match(/property=["'](?:product:price:amount|og:price:amount)["'][^>]*content=["']([0-9]+(?:\.[0-9]{1,2})?)["']/i)
    || html.match(/content=["']([0-9]+(?:\.[0-9]{1,2})?)["'][^>]*property=["'](?:product:price:amount|og:price:amount)["']/i);
  if (metaMatch && metaMatch[1]) {
    const val = parseFloat(metaMatch[1]);
    if (val >= minPrice && val <= maxPrice) return val;
  }

  // 3. Inline JSON price fields
  const inlineJsonMatch = html.match(/["'](?:price|sellingPrice|currentPrice)["']\s*:\s*["']?([0-9]+\.[0-9]{2})["']?/i);
  if (inlineJsonMatch && inlineJsonMatch[1]) {
    const val = parseFloat(inlineJsonMatch[1]);
    if (val >= minPrice && val <= maxPrice) return val;
  }

  return null;
}

async function fetchViaSearchFallback(config) {
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    const searchUrl = 'https://html.duckduckgo.com/html/?q=' + encodeURIComponent(config.searchQuery);
    const res = await fetch(searchUrl, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36',
        'Accept-Language': 'en-GB,en;q=0.9'
      }
    });
    clearTimeout(timeout);
    if (!res.ok) return null;

    const text = await res.text();
    const poundMatches = [...text.matchAll(/£\s*([0-9]+\.[0-9]{2})/g)];
    for (const m of poundMatches) {
      const val = parseFloat(m[1]);
      if (!isNaN(val) && val >= config.minPrice && val <= config.maxPrice) {
        return {
          price: val,
          source: config.source + ' (Index)',
          inStock: true
        };
      }
    }
    return null;
  } catch (_) {
    return null;
  }
}

async function fetchProductPrice(config) {
  // Attempt 1: Direct product page
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 4500);
    const response = await fetch(config.url, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-GB,en;q=0.9'
      }
    });
    clearTimeout(timeout);

    if (response.ok) {
      const html = await response.text();
      const price = extractPriceFromHtml(html, config.minPrice, config.maxPrice);
      if (price) {
        return {
          price,
          source: config.source + ' Live',
          inStock: !/out of stock|sold out/i.test(html)
        };
      }
    }
  } catch (_) {}

  // Attempt 2: Search index snippet fallback (bypasses retailer Cloudflare WAF)
  return await fetchViaSearchFallback(config);
}

export async function handler() {
  const entries = Object.entries(TARGETS);
  const results = await Promise.all(
    entries.map(async ([id, config]) => [id, await fetchProductPrice(config)])
  );

  const prices = {};
  for (const [id, result] of results) {
    if (result) prices[id] = result;
  }

  return {
    statusCode: 200,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'public, max-age=300, s-maxage=1800'
    },
    body: JSON.stringify({
      updatedAt: new Date().toISOString(),
      prices
    })
  };
}
