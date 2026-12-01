export const prerender = true;

export function GET(c: any) {
  const xml =
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">` +
    `<url><loc>https://c7t.dev/</loc></url>` +
    `<url><loc>https://c7t.dev/guides/getting-started</loc></url>` +
    `<url><loc>https://c7t.dev/guides/state-receipts</loc></url>` +
    `</urlset>`;
  return c.text(xml, 200, { "Content-Type": "application/xml; charset=utf-8" });
}
