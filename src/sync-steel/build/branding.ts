// Sync Steel's branding, applied at build time by vite.sync-steel.config.ts so upstream's
// index.html, vite.config.ts and public/ stay untouched.
//
// Every rewrite must match: if upstream changes index.html so one no longer does, the build
// (and branding.test.ts) fails instead of quietly shipping Forge Steel's branding or analytics.

export const SYNC_STEEL_BRAND = {
	name: 'Sync Steel',
	description: 'Your Draw Steel heroes, synced across your group\'s devices. An unofficial fork of Forge Steel.',
	url: 'https://syncsteel.app/',
	themeColor: '#2f4858',
	icons: [
		{ src: '/sync-steel/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
		{ src: '/sync-steel/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
		{ src: '/sync-steel/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' }
	]
};

// Sync Steel's stand-in for the Google tag: the same global, sending nothing
export const GTAG_STUB = '<script>function gtag() {}</script>';

const escapeAttr = (value: string) => value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

const replaceOnce = (html: string, pattern: RegExp, replacement: string, what: string) => {
	if (!pattern.test(html)) {
		throw new Error(`Sync Steel branding: upstream's index.html no longer has ${what}`);
	}
	return html.replace(pattern, replacement);
};

const setMeta = (html: string, attr: 'name' | 'property', key: string, value: string) => {
	const pattern = new RegExp(`<meta ${attr}="${key.replace(/[.:]/g, '\\$&')}" content="[^"]*"\\s*/?>`);
	return replaceOnce(html, pattern, `<meta ${attr}="${key}" content="${escapeAttr(value)}" />`, `the ${key} meta tag`);
};

export const brandIndexHtml = (html: string) => {
	const brand = SYNC_STEEL_BRAND;
	let out = html;
	out = replaceOnce(out, /<link rel="icon"[^>]*>/, '<link rel="icon" type="image/png" href="/sync-steel/favicon-64.png" />', 'the favicon link');
	out = replaceOnce(out, /<link rel="apple-touch-icon"[^>]*>/, '<link rel="apple-touch-icon" sizes="180x180" href="/sync-steel/apple-touch-icon.png" />', 'the apple-touch-icon link');
	out = setMeta(out, 'name', 'description', brand.description);
	out = setMeta(out, 'property', 'og:description', brand.description);
	out = setMeta(out, 'property', 'og:title', brand.name);
	out = setMeta(out, 'property', 'og:site_name', brand.name);
	out = setMeta(out, 'property', 'og:image', `${brand.url}sync-steel/icon-512.png`);
	out = setMeta(out, 'property', 'og:image:width', '512');
	out = setMeta(out, 'property', 'og:image:height', '512');
	out = setMeta(out, 'property', 'og:image:alt', brand.name);
	out = setMeta(out, 'property', 'og:url', brand.url);
	out = setMeta(out, 'name', 'twitter:card', 'summary');
	out = setMeta(out, 'name', 'theme-color', brand.themeColor);
	out = setMeta(out, 'name', 'apple-mobile-web-app-title', brand.name);
	out = replaceOnce(out, /<title>[^<]*<\/title>/, `<title>${brand.name}</title>`, 'a <title>');

	// Upstream's Google Analytics would report this group's use to upstream's account. Its code
	// (src/utils/analytics.ts) still calls the global gtag() when heroes and homebrew are saved,
	// so a no-op takes the tag's place: without it those saves throw "gtag is not defined".
	out = replaceOnce(out, /<!-- Google tag \(gtag\.js\) -->\s*<script async src="https:\/\/www\.googletagmanager\.com\/[^"]*"><\/script>\s*<script>[\s\S]*?<\/script>/, GTAG_STUB, 'the Google tag');
	if (/googletagmanager|dataLayer|gtag\('config'/.test(out)) {
		throw new Error('Sync Steel branding: index.html still loads Google Analytics');
	}
	if (/content="Forge Steel[^"]*"|<title>Forge Steel/.test(out)) {
		throw new Error('Sync Steel branding: index.html still names the app Forge Steel');
	}
	return out;
};

export const brandManifest = (json: string) => {
	const brand = SYNC_STEEL_BRAND;
	const manifest = JSON.parse(json) as Record<string, unknown>;
	if (typeof manifest.name !== 'string' || !Array.isArray(manifest.icons)) {
		throw new Error('Sync Steel branding: the web manifest has an unexpected shape');
	}
	manifest.name = brand.name;
	manifest.short_name = brand.name;
	manifest.description = brand.description;
	manifest.theme_color = brand.themeColor;
	manifest.icons = brand.icons;
	// Upstream's install screenshots show Forge Steel
	delete manifest.screenshots;
	return JSON.stringify(manifest);
};

// The app's own text and icon: upstream's title hook, logo and so on name Forge Steel, so without these
// every tab would say "Forge Steel - …". vite.sync-steel.config.ts runs brandSource on each file under src/.
//
// Only the places where the app introduces itself, or marks what it made, change. Credits, the license
// notice, the Help pages and "Forge Steel Warehouse" (a real service) keep upstream's name.

interface SourceRewrite {
	from: string;
	to: string;
	// How often `from` appears, if not once
	count?: number;
}

// From public/, so the same path works in an import and in a CSS url(). The shield's size: 512 × 512.
export const BRAND_ICON = '/sync-steel/icon-512.png';

const SHIELD_IMPORT: SourceRewrite = { from: '\'@/assets/shield.png\'', to: `'${BRAND_ICON}'` };

export const SOURCE_REWRITES: Record<string, SourceRewrite[]> = {
	'src/hooks/use-title.ts': [
		{ from: 'Forge Steel', to: SYNC_STEEL_BRAND.name, count: 3 }
	],
	'src/components/panels/logo/logo-panel.tsx': [
		SHIELD_IMPORT,
		{ from: '\'Forge Steel\'', to: `'${SYNC_STEEL_BRAND.name}'` }
	],
	'src/components/panels/app-footer/app-footer.tsx': [
		SHIELD_IMPORT,
		{ from: '<b>FORGE STEEL</b> uses cookies', to: '<b>SYNC STEEL</b> uses cookies' }
	],
	'src/components/pages/session/second-screen/session-second-screen-page.tsx': [
		{ from: 'subheader=\'Forge Steel\'', to: `subheader='${SYNC_STEEL_BRAND.name}'` }
	],
	'src/components/pages/welcome/welcome-page.tsx': [
		{ from: '<b>FORGE STEEL</b> is an app for', to: '<b>SYNC STEEL</b> is an unofficial fork of <b>FORGE STEEL</b>, an app for' }
	],
	// The logo above these lines is Sync Steel's: credit Forge Steel, not the fork, to its author, and
	// don't send them the fork's bugs
	'src/components/modals/about/about-modal.tsx': [
		{ from: 'Designed by <a', to: 'Sync Steel is an unofficial fork of <a href=\'https://forgesteel.net\' target=\'_blank\'>Forge Steel</a>, which is designed by <a' },
		{ from: 'To suggest a new feature or improvement, or to report a bug, go', to: 'To suggest a new feature or improvement for Forge Steel itself, or to report a bug that also happens there, go' },
		{ from: 'If you would like to contribute to this project, you', to: 'If you would like to contribute to Forge Steel, you' }
	],
	'src/components/panels/classic-sheet/header-image/header-image.tsx': [
		{ from: 'Made with Forge Steel', to: `Made with ${SYNC_STEEL_BRAND.name}` }
	],
	'src/components/panels/classic-sheet/header-image/header-image.scss': [
		{ from: '\'../../../../assets/shield.png\'', to: `'${BRAND_ICON}'`, count: 2 }
	],
	'src/components/pages/fallback/fallback-page.tsx': [
		SHIELD_IMPORT
	],
	// The exported PDFs' details
	'src/utils/utils.ts': [
		{ from: 'subject: \'Forge Steel Hero sheet\'', to: `subject: '${SYNC_STEEL_BRAND.name} Hero sheet'` },
		{ from: 'creator: \'Forge Steel\'', to: `creator: '${SYNC_STEEL_BRAND.name}'` }
	]
};

// `path` is relative to the root, with forward slashes. Returns the code unchanged if there's nothing to rebrand.
export const brandSource = (path: string, code: string) => {
	const out = (SOURCE_REWRITES[path] ?? []).reduce((text, { from, to, count = 1 }) => {
		const parts = text.split(from);
		if (parts.length - 1 !== count) {
			throw new Error(`Sync Steel branding: expected ${count} of "${from}" in upstream's ${path}, found ${parts.length - 1}`);
		}
		return parts.join(to);
	}, code);
	// Also catches a new use of the shield in a file that isn't listed
	if (/assets\/shield\.png/.test(out)) {
		throw new Error(`Sync Steel branding: ${path} still uses Forge Steel's shield`);
	}
	return out;
};
