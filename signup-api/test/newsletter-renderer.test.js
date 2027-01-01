'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  generateNewsletterHtml,
  makeUnsubscribeToken,
  verifyUnsubscribeToken,
} = require('../newsletter-renderer');

test('renders a safe reviewable newsletter with all required sections', () => {
  const html = generateNewsletterHtml({
    siteUrl: 'https://zayninrevolt.github.io/dokkadoki-site/',
    logoUrl: 'https://zayninrevolt.github.io/dokkadoki-site/logo.png',
    blogPosts: Array.from({ length: 4 }, (_, index) => ({
      title: index === 0 ? '<Opening>' : `Blog ${index + 1}`,
      url: `https://example.com/blog/${index + 1}/`,
      summary: index === 0 ? 'Hello & welcome' : `Summary ${index + 1}`,
    })),
    ebayItems: Array.from({ length: 8 }, (_, index) => ({
      title: `Listing ${index + 1}`,
      url: index === 0 ? 'javascript:alert(1)' : `https://www.ebay.co.uk/itm/${index + 1}`,
      image: `https://i.ebayimg.com/${index + 1}.jpg`,
      price: '12.50',
      currency: 'GBP',
    })),
    events: Array.from({ length: 6 }, (_, index) => ({
      title: `Event ${index + 1}`,
      url: `https://example.com/events/${index + 1}/`,
      date: `${12 + index} September 2026`,
      venue: 'Bury',
      image: `https://example.com/events/${index + 1}/cover.png`,
    })),
    manga: [{ title: 'Yotsuba&!, Vol. 1', author: 'Kiyohiko Azuma' }],
    unsubscribeUrl: 'https://api.example.com/api/newsletter/unsubscribe?token=safe',
  });

  assert.match(html, /text-align:center/);
  assert.match(html, /Latest from the Blog/);
  assert.match(html, /Latest on eBay/);
  assert.match(html, /Upcoming Events/);
  assert.match(html, /Recently Added Manga/);
  assert.match(html, /Memberships are coming soon/);
  assert.match(html, /Unsubscribe/);
  assert.match(html, /&lt;Opening&gt;/);
  assert.doesNotMatch(html, /javascript:/i);
  assert.equal((html.match(/class="ebay-item"/g) || []).length, 6);
  assert.match(html, /class="newsletter-hero(?:\s|\")/);
  assert.match(html, /@media only screen and \(max-width:620px\)/);
  assert.equal((html.match(/class="stack-column blog-card"/g) || []).length, 4);
  assert.equal((html.match(/class="stack-column ebay-product"/g) || []).length, 6);
  assert.equal((html.match(/class="stack-column event-card"/g) || []).length, 6);
  assert.match(html, /https:\/\/example\.com\/events\/1\/cover\.png/);
  assert.match(html, /#bfe3f2/i);
  assert.match(html, /#8fcbe6/i);
  assert.match(html, /#42556b/i);
  assert.match(html, /role="presentation"/);
});

test('creates tamper-evident unsubscribe tokens without exposing the email', () => {
  const token = makeUnsubscribeToken('reader@example.com', 'a'.repeat(32));
  assert.equal(token.includes('reader@example.com'), false);
  assert.equal(verifyUnsubscribeToken(token, 'a'.repeat(32)), 'reader@example.com');
  assert.equal(verifyUnsubscribeToken(token + 'x', 'a'.repeat(32)), null);
});

test('omits the blog section entirely when no posts were published last month', () => {
  const html = generateNewsletterHtml({
    siteUrl: 'https://dokkadoki.co.uk/',
    blogPosts: [],
    ebayItems: [{ title: 'Listing', url: 'https://www.ebay.co.uk/itm/1', image: 'https://i.ebayimg.com/1.jpg', price: '9.99', currency: 'GBP' }],
    events: [],
    manga: [],
    unsubscribeUrl: 'https://api.dokkadoki.co.uk/api/newsletter/unsubscribe?token=safe',
  });

  assert.doesNotMatch(html, /Latest from the Blog/);
  assert.doesNotMatch(html, /No new blog posts this month/);
  assert.match(html, /Latest on eBay/);
});

test('adds the New Year sign-off to January editions, above the unsubscribe footer', () => {
  const html = generateNewsletterHtml({
    editionId: '2027-01',
    siteUrl: 'https://dokkadoki.co.uk/',
    blogPosts: [],
    ebayItems: [{ title: 'Listing', url: 'https://www.ebay.co.uk/itm/1', image: 'https://i.ebayimg.com/1.jpg', price: '9.99', currency: 'GBP' }],
    events: [],
    manga: [],
    unsubscribeUrl: 'https://api.dokkadoki.co.uk/api/newsletter/unsubscribe?token=safe',
  });

  const signoff = html.indexOf('Happy New Year');
  const footer = html.indexOf('You are receiving this because you opted in');
  assert.notEqual(signoff, -1);
  assert.notEqual(footer, -1);
  assert.equal(signoff < footer, true);
});

test('does not add the New Year sign-off to other editions', () => {
  const html = generateNewsletterHtml({
    editionId: '2026-12',
    siteUrl: 'https://dokkadoki.co.uk/',
    blogPosts: [],
    ebayItems: [{ title: 'Listing', url: 'https://www.ebay.co.uk/itm/1', image: 'https://i.ebayimg.com/1.jpg', price: '9.99', currency: 'GBP' }],
    events: [],
    manga: [],
    unsubscribeUrl: 'https://api.dokkadoki.co.uk/api/newsletter/unsubscribe?token=safe',
  });

  assert.doesNotMatch(html, /Happy New Year/);
});
