import { BRAND_ICON, GTAG_STUB, SOURCE_REWRITES, SYNC_STEEL_BRAND, brandIndexHtml, brandManifest, brandSource } from '@/sync-steel/build/branding';
import { describe, expect, it } from 'vitest';
// @ts-expect-error The root package has no Node types
import { globSync, readFileSync } from 'node:fs';
import indexHtml from '../../../index.html?raw';

// Runs the branding against upstream's real index.html, so an upstream change that breaks it fails here

describe('brandIndexHtml', () => {
	const branded = brandIndexHtml(indexHtml);

	it('renames the app and swaps the icons', () => {
		expect(branded).toContain('<title>Sync Steel</title>');
		expect(branded).toContain('<meta name="apple-mobile-web-app-title" content="Sync Steel" />');
		expect(branded).toContain('href="/sync-steel/apple-touch-icon.png"');
		expect(branded).toContain('href="/sync-steel/favicon-64.png"');
		expect(branded).toContain(`<meta property="og:url" content="${SYNC_STEEL_BRAND.url}" />`);
		expect(branded).toContain(`<meta name="theme-color" content="${SYNC_STEEL_BRAND.themeColor}" />`);
		expect(branded).not.toContain('forgesteel.net');
	});

	it('removes upstream\'s Google Analytics', () => {
		expect(branded).not.toMatch(/googletagmanager|dataLayer|G-[A-Z0-9]+/);
	});

	// Upstream's Analytics calls the global gtag() on every hero and homebrew save
	it('leaves a global gtag that does nothing, before the app loads', () => {
		expect(branded).toContain(GTAG_STUB);
		expect(branded.indexOf(GTAG_STUB)).toBeLessThan(branded.indexOf('src="/src/index.tsx"'));
		const script = /<script>([\s\S]*?)<\/script>/.exec(GTAG_STUB)![1];
		const gtag = new Function(`${script}; return gtag;`)() as (...args: unknown[]) => unknown;
		expect(gtag('event', 'hero_edited', { class: 'fury' })).toBeUndefined();
	});

	it('keeps the app', () => {
		expect(branded).toContain('<div id="root"></div>');
		expect(branded).toContain('src="/src/index.tsx"');
	});

	it('fails loudly when upstream\'s markup changes', () => {
		expect(() => brandIndexHtml(indexHtml.replace(/<title>[^<]*<\/title>/, ''))).toThrow(/<title>/);
		expect(() => brandIndexHtml(indexHtml.replace('<!-- Google tag (gtag.js) -->', ''))).toThrow(/Google tag/);
	});
});

describe('brandManifest', () => {
	it('replaces the name, colours and icons, and drops upstream\'s screenshots', () => {
		const manifest = JSON.parse(brandManifest(JSON.stringify({
			name: 'Forge Steel',
			short_name: 'Forge Steel',
			start_url: '/',
			theme_color: '#1890ff',
			icons: [ { src: '/shield.png' } ],
			screenshots: [ { src: '/pwa/wide.png' } ]
		})));
		expect(manifest).toEqual({
			name: 'Sync Steel',
			short_name: 'Sync Steel',
			description: SYNC_STEEL_BRAND.description,
			start_url: '/',
			theme_color: SYNC_STEEL_BRAND.themeColor,
			icons: SYNC_STEEL_BRAND.icons
		});
	});
});

// CI doesn't run the branded build, so these run its rewrites against upstream's real files
describe('brandSource', () => {
	// Read from disk, because Vitest gives stylesheets no content, even with ?raw
	const components = globSync('src/components/**/*.{ts,tsx,scss}') as string[];
	const paths = [ ...components.map(path => path.replace(/\\/g, '/')), 'src/hooks/use-title.ts', 'src/utils/utils.ts' ];
	const sources = Object.fromEntries(paths.map(path => [ path, readFileSync(path, 'utf8') as string ]));
	const branded = (path: string) => brandSource(path, sources[path]);

	// If this fails, upstream changed a line that names the app: update SOURCE_REWRITES
	it.each(Object.keys(SOURCE_REWRITES))('rebrands upstream\'s current %s', path => {
		expect(sources[path], path).toBeDefined();
		expect(branded(path)).toMatch(/sync.steel/i);
	});

	it('names Sync Steel in every page title', () => {
		const hook = branded('src/hooks/use-title.ts');
		expect(hook).toContain('document.title = `Sync Steel - ${title}`;');
		expect(hook).not.toContain('Forge Steel');
	});

	it('names Sync Steel in the logo', () => {
		const logo = branded('src/components/panels/logo/logo-panel.tsx');
		expect(logo).toContain(`import shield from '${BRAND_ICON}';`);
		expect(logo).not.toContain('Forge Steel');
	});

	it('keeps Forge Steel\'s credit and license notice', () => {
		const about = branded('src/components/modals/about/about-modal.tsx');
		expect(about).toContain('Andy Aiken</a>');
		expect(about).toContain('<b>FORGE STEEL</b> is an independent product published under the DRAW STEEL Creator License');
	});

	// If this fails, upstream used the shield somewhere new: add the file to SOURCE_REWRITES
	it('leaves no shield in any component', () => {
		expect(Object.keys(sources).length).toBeGreaterThan(100);
		Object.keys(sources).forEach(path => expect(() => branded(path)).not.toThrow());
	});

	it('fails loudly when upstream\'s source changes, or uses the shield somewhere new', () => {
		expect(() => brandSource('src/hooks/use-title.ts', 'document.title = title;')).toThrow(/expected 3 of "Forge Steel"/);
		expect(() => brandSource('src/components/new.tsx', 'import shield from \'@/assets/shield.png\';')).toThrow(/shield/);
	});

	it('leaves other files alone', () => {
		const code = 'const label = \'Forge Steel Warehouse\';';
		expect(brandSource('src/components/other.tsx', code)).toBe(code);
	});
});
