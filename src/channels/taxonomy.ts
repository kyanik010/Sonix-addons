import fs from 'fs';
import path from 'path';

export type QualityTag = '4K' | 'FHD' | 'HD' | 'SD' | 'STANDARD';
export type CategoryKind = 'brand' | 'general' | 'review';

export interface CategoryRule {
  slug: string;
  name: string;
  nameAr: string;
  kind: CategoryKind;
  priority: number;
  generalFallback?: string;
  sourceMatches?: string[];
  patterns: string[];
}

export interface TaxonomyRulesConfig {
  version: string;
  unclassifiedCategory: {
    slug: string;
    name: string;
    nameAr: string;
    kind: 'review';
    description: string;
  };
  excludedSourceGroups: string[];
  brandCategories: CategoryRule[];
  generalCategories: CategoryRule[];
}

export interface ChannelRecord {
  id: string;
  rawName: string;
  name: string;
  baseName: string;
  normalizedName: string;
  quality: QualityTag;
  brand?: string;
  brandName?: string;
  categories: string[];
  primaryCategory: string;
  countryId: string;
  countryName: string;
  logo?: string;
  poster?: string;
  background?: string;
  source: 'lists.json' | 'lista-it.m3u' | 'runtime-vavoo';
  sourceCategory?: string | null;
  variantCount: number;
}

export interface CategorySummary {
  slug: string;
  name: string;
  nameAr: string;
  kind: CategoryKind;
  priority: number;
  channelCount: number;
  qualityBreakdown: Record<QualityTag, number>;
}

export interface TaxonomyReport {
  generatedAt: string;
  rulesVersion: string;
  totalRawEntries: number;
  excludedEntries: number;
  totalUniqueChannels: number;
  duplicatesCollapsed: number;
  classifiedCount: number;
  unclassifiedCount: number;
  classificationCoveragePct: number;
  multiCategoryChannels: number;
  qualityBreakdown: Record<QualityTag, number>;
  categories: Array<CategorySummary & { sampleChannels: string[] }>;
  unclassifiedSample: Array<{ id: string; name: string; countryId: string; sourceCategory?: string | null }>;
}

type RawListEntry = {
  name?: string;
  country?: string;
  logo?: string | null;
  category?: string | null;
};

type CoverMaps = {
  ita_portrait_map?: Record<string, string>;
  world_portrait_map?: Record<string, string>;
  landscape_map?: Record<string, string>;
};

const COUNTRY_NAME_TO_ID: Record<string, { id: string; name: string }> = {
  italy: { id: 'it', name: 'Italia' },
  italia: { id: 'it', name: 'Italia' },
  it: { id: 'it', name: 'Italia' },
  france: { id: 'fr', name: 'France' },
  fr: { id: 'fr', name: 'France' },
  germany: { id: 'de', name: 'Germany' },
  de: { id: 'de', name: 'Germany' },
  spain: { id: 'es', name: 'Spain' },
  es: { id: 'es', name: 'Spain' },
  portugal: { id: 'pt', name: 'Portugal' },
  pt: { id: 'pt', name: 'Portugal' },
  netherlands: { id: 'nl', name: 'Nederland' },
  nederland: { id: 'nl', name: 'Nederland' },
  nl: { id: 'nl', name: 'Nederland' },
  albania: { id: 'al', name: 'Albania' },
  al: { id: 'al', name: 'Albania' },
  turkey: { id: 'tr', name: 'Turkey' },
  'türkiye': { id: 'tr', name: 'Turkey' },
  tr: { id: 'tr', name: 'Turkey' },
  'united kingdom': { id: 'uk', name: 'United Kingdom' },
  uk: { id: 'uk', name: 'United Kingdom' },
  england: { id: 'uk', name: 'United Kingdom' },
  'great britain': { id: 'uk', name: 'United Kingdom' },
  arabia: { id: 'ar', name: 'Arabia' },
  arabic: { id: 'ar', name: 'Arabia' },
  'saudi arabia': { id: 'ar', name: 'Arabia' },
  ar: { id: 'ar', name: 'Arabia' },
  balkans: { id: 'bk', name: 'Balkans' },
  bk: { id: 'bk', name: 'Balkans' },
  russia: { id: 'ru', name: 'Russia' },
  ru: { id: 'ru', name: 'Russia' },
  romania: { id: 'ro', name: 'Romania' },
  ro: { id: 'ro', name: 'Romania' },
  poland: { id: 'pl', name: 'Poland' },
  pl: { id: 'pl', name: 'Poland' },
  bulgaria: { id: 'bg', name: 'Bulgaria' },
  bg: { id: 'bg', name: 'Bulgaria' },
};

export function mapCountryName(raw?: string): { id: string; name: string } | null {
  const key = (raw || '').trim().toLowerCase();
  return COUNTRY_NAME_TO_ID[key] || null;
}

export function cleanupChannelName(name: string): string {
  if (!name) return 'Unknown';
  return name
    .replace(/\s*(\.[a-z0-9]{1,3})+$/i, '')
    .replace(/\s*\((?:\d+|[A-Za-z]{1,3})\)\s*$/i, '')
    .trim();
}

export function normalizeForMatch(s: string): string {
  return (s || '')
    .toLowerCase()
    .replace(/\bhd\b|\bfhd\b|\buhd\b|\b4k\b|\bsd\b|\btv\b|\bchannel\b|\bplus\b/g, ' ')
    .replace(/\bsports\b/g, 'sport')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function normalizeSlugKey(name: string): string {
  return (name || '')
    .toLowerCase()
    .trim()
    .replace(/&/g, ' and ')
    .replace(/\s+/g, '-')
    .replace(/[^a-z0-9\-]/g, '')
    .replace(/\-+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export function detectQuality(name: string): QualityTag {
  const upper = (name || '').toUpperCase();
  if (/\b(4K|UHD|2160P)\b/.test(upper)) return '4K';
  if (/\b(FHD|1080P)\b/.test(upper)) return 'FHD';
  if (/\b(HD|720P)\b/.test(upper)) return 'HD';
  if (/\b(SD|480P|360P)\b/.test(upper)) return 'SD';
  return 'STANDARD';
}

export function buildDeterministicChannelId(baseName: string, countryId: string): string {
  return `vavoo_${encodeURIComponent(baseName)}|group:${countryId}`;
}

function resolveFirstExisting(candidates: string[]): string | null {
  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) return p;
    } catch {
      // ignore
    }
  }
  return null;
}

function loadTaxonomyRules(): TaxonomyRulesConfig {
  const file = resolveFirstExisting([
    path.join(__dirname, 'taxonomy-rules.json'),
    path.resolve(__dirname, '../../src/channels/taxonomy-rules.json'),
    path.resolve(process.cwd(), 'src/channels/taxonomy-rules.json'),
    path.resolve(process.cwd(), 'dist/channels/taxonomy-rules.json'),
  ]);
  if (!file) {
    throw new Error('taxonomy-rules.json not found');
  }
  return JSON.parse(fs.readFileSync(file, 'utf8')) as TaxonomyRulesConfig;
}

function loadCoverMaps(): CoverMaps {
  const file = resolveFirstExisting([
    path.resolve(__dirname, '../channel-cover-maps.generated.json'),
    path.resolve(__dirname, '../../src/channel-cover-maps.generated.json'),
    path.resolve(process.cwd(), 'dist/channel-cover-maps.generated.json'),
    path.resolve(process.cwd(), 'src/channel-cover-maps.generated.json'),
  ]);
  if (!file) return {};
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as CoverMaps;
  } catch {
    return {};
  }
}

function findCover(map: Record<string, string> | undefined, name: string): string | undefined {
  if (!map) return undefined;
  const keys = Array.from(new Set([normalizeSlugKey(name), normalizeSlugKey(cleanupChannelName(name))])).filter(Boolean);
  for (const k of keys) {
    if (map[k]) return map[k];
  }
  for (const k of keys) {
    for (const sfx of ['-1', '-2', '-3', '-d', '-mpd', '-backup']) {
      if (map[`${k}${sfx}`]) return map[`${k}${sfx}`];
    }
  }
  return undefined;
}

type CompiledRule = CategoryRule & { regexes: RegExp[] };

export class ChannelTaxonomyService {
  private rules: TaxonomyRulesConfig;
  private brandRules: CompiledRule[];
  private generalRules: CompiledRule[];
  private excludedGroupRegexes: RegExp[];
  private categoryMetaMap: Map<string, { slug: string; name: string; nameAr: string; kind: CategoryKind; priority: number }>;

  private channelsById: Map<string, ChannelRecord> = new Map();
  private channelsList: ChannelRecord[] = [];
  private channelsByCategory: Map<string, ChannelRecord[]> = new Map();
  private categoriesList: CategorySummary[] = [];
  private coverMaps: CoverMaps = {};

  private stats = {
    totalRawEntries: 0,
    excludedEntries: 0,
    duplicatesCollapsed: 0,
  };

  constructor() {
    this.rules = loadTaxonomyRules();
    this.brandRules = this.rules.brandCategories
      .map(r => ({ ...r, regexes: r.patterns.map(p => new RegExp(p, 'i')) }))
      .sort((a, b) => a.priority - b.priority);
    this.generalRules = this.rules.generalCategories
      .map(r => ({ ...r, regexes: r.patterns.map(p => new RegExp(p, 'i')) }))
      .sort((a, b) => a.priority - b.priority);
    this.excludedGroupRegexes = (this.rules.excludedSourceGroups || []).map(p => new RegExp(p, 'i'));

    this.categoryMetaMap = new Map();
    for (const r of this.brandRules) {
      this.categoryMetaMap.set(r.slug, { slug: r.slug, name: r.name, nameAr: r.nameAr, kind: 'brand', priority: r.priority });
    }
    for (const r of this.generalRules) {
      this.categoryMetaMap.set(r.slug, { slug: r.slug, name: r.name, nameAr: r.nameAr, kind: 'general', priority: 1000 + r.priority });
    }
    const u = this.rules.unclassifiedCategory;
    this.categoryMetaMap.set(u.slug, { slug: u.slug, name: u.name, nameAr: u.nameAr, kind: 'review', priority: 9999 });

    this.coverMaps = loadCoverMaps();
    this.reloadFromDisk();
  }

  public reloadFromDisk(): void {
    this.channelsById.clear();
    this.stats = { totalRawEntries: 0, excludedEntries: 0, duplicatesCollapsed: 0 };

    // 1. Load lista-it.m3u
    const itFile = resolveFirstExisting([
      path.resolve(__dirname, '../lista-it.m3u'),
      path.resolve(__dirname, '../../src/channels/lista-it.m3u'),
      path.resolve(process.cwd(), 'dist/lista-it.m3u'),
      path.resolve(process.cwd(), 'src/channels/lista-it.m3u'),
    ]);
    if (itFile) {
      const lines = fs.readFileSync(itFile, 'utf8').split(/\r?\n/);
      for (const line of lines) {
        if (!line.startsWith('#EXTINF')) continue;
        this.stats.totalRawEntries++;
        const groupMatch = line.match(/group-title="([^"]+)"/);
        const logoMatch = line.match(/tvg-logo="([^"]+)"/);
        const coverPortraitMatch = line.match(/tvg-cover-portrait="([^"]+)"/);
        const coverLandscapeMatch = line.match(/tvg-cover-landscape="([^"]+)"/);
        const commaIdx = line.indexOf(',');
        const rawName = commaIdx >= 0 ? line.slice(commaIdx + 1).trim() : '';
        const group = (groupMatch?.[1] || '').trim();
        if (this.excludedGroupRegexes.some(rx => rx.test(group))) {
          this.stats.excludedEntries++;
          continue;
        }
        if (!rawName) continue;
        this.upsertChannel({
          rawName,
          countryId: 'it',
          countryName: 'Italia',
          logo: logoMatch?.[1] || undefined,
          poster: coverPortraitMatch?.[1] || findCover(this.coverMaps.ita_portrait_map, rawName),
          background: coverLandscapeMatch?.[1] || findCover(this.coverMaps.landscape_map, rawName),
          source: 'lista-it.m3u',
          sourceCategory: group || null,
        });
      }
    }

    // 2. Load lists.json
    const listsFile = resolveFirstExisting([
      path.join(__dirname, 'lists.json'),
      path.resolve(__dirname, '../../src/channels/lists.json'),
      path.resolve(process.cwd(), 'dist/channels/lists.json'),
      path.resolve(process.cwd(), 'src/channels/lists.json'),
    ]);
    if (listsFile) {
      const arr = JSON.parse(fs.readFileSync(listsFile, 'utf8')) as RawListEntry[];
      if (Array.isArray(arr)) {
        for (const item of arr) {
          this.stats.totalRawEntries++;
          const rawName = String(item?.name || '').trim();
          const mappedCountry = mapCountryName(item?.country);
          if (!rawName || !mappedCountry) {
            this.stats.excludedEntries++;
            continue;
          }
          if (mappedCountry.id === 'it') continue; // Italy handled via lista-it.m3u
          const sourceCategory = item?.category ? String(item.category).trim() : null;
          if (sourceCategory && this.excludedGroupRegexes.some(rx => rx.test(sourceCategory))) {
            this.stats.excludedEntries++;
            continue;
          }
          this.upsertChannel({
            rawName,
            countryId: mappedCountry.id,
            countryName: mappedCountry.name,
            logo: item?.logo ? String(item.logo).trim() : undefined,
            poster: findCover(this.coverMaps.world_portrait_map, rawName),
            background: findCover(this.coverMaps.landscape_map, rawName),
            source: 'lists.json',
            sourceCategory,
          });
        }
      }
    }

    this.rebuildIndexes();
  }

  public mergeRuntimeCountryChannels(countryId: string, items: Array<{ name?: string; poster?: string }>): void {
    const mapped = mapCountryName(countryId);
    if (!mapped || !Array.isArray(items) || !items.length) return;
    let addedOrUpdated = false;
    for (const it of items) {
      const rawName = String(it?.name || '').trim();
      if (!rawName) continue;
      const baseName = cleanupChannelName(rawName);
      const id = buildDeterministicChannelId(baseName, mapped.id);
      if (!this.channelsById.has(id)) {
        this.upsertChannel({
          rawName,
          countryId: mapped.id,
          countryName: mapped.name,
          logo: it?.poster || undefined,
          source: 'runtime-vavoo',
          sourceCategory: null,
        });
        addedOrUpdated = true;
      }
    }
    if (addedOrUpdated) {
      this.rebuildIndexes();
    }
  }

  private classifyChannel(baseName: string, sourceCategory?: string | null): {
    brand?: string;
    brandName?: string;
    categories: string[];
    primaryCategory: string;
  } {
    const categories: string[] = [];
    let brand: string | undefined;
    let brandName: string | undefined;
    const matchTarget = `${baseName}`;

    // 1. Network / Brand matching (exact regex word boundaries)
    for (const rule of this.brandRules) {
      if (rule.regexes.some(rx => rx.test(matchTarget))) {
        if (!brand) {
          brand = rule.slug;
          brandName = rule.name;
        }
        if (!categories.includes(rule.slug)) categories.push(rule.slug);
        if (rule.generalFallback && !categories.includes(rule.generalFallback)) {
          categories.push(rule.generalFallback);
        }
      }
    }

    // 2. General category matching via keywords
    for (const rule of this.generalRules) {
      if (rule.regexes.some(rx => rx.test(matchTarget))) {
        if (!categories.includes(rule.slug)) categories.push(rule.slug);
      }
    }

    // 3. Explicit source category mapping (if not Altro / Pluto)
    const srcLower = (sourceCategory || '').trim().toLowerCase();
    if (srcLower) {
      for (const rule of this.generalRules) {
        if (rule.sourceMatches?.some(m => m.toLowerCase() === srcLower)) {
          // Avoid overwriting more specific classification with generic 'altro'
          if (srcLower === 'altro' && categories.length > 0) continue;
          if (!categories.includes(rule.slug)) categories.push(rule.slug);
        }
      }
    }

    // 4. Unclassified review bucket if nothing matched
    if (categories.length === 0) {
      categories.push(this.rules.unclassifiedCategory.slug);
    }

    const primaryCategory = categories[0];
    return { brand, brandName, categories, primaryCategory };
  }

  private upsertChannel(input: {
    rawName: string;
    countryId: string;
    countryName: string;
    logo?: string;
    poster?: string;
    background?: string;
    source: 'lists.json' | 'lista-it.m3u' | 'runtime-vavoo';
    sourceCategory?: string | null;
  }): void {
    const baseName = cleanupChannelName(input.rawName);
    const id = buildDeterministicChannelId(baseName, input.countryId);
    const existing = this.channelsById.get(id);
    if (existing) {
      this.stats.duplicatesCollapsed++;
      existing.variantCount += 1;
      if (!existing.logo && input.logo) existing.logo = input.logo;
      if (!existing.poster && input.poster) existing.poster = input.poster;
      if (!existing.background && input.background) existing.background = input.background;
      if (!existing.sourceCategory && input.sourceCategory) existing.sourceCategory = input.sourceCategory;
      // Re-run classification if newly discovered sourceCategory enriches it
      const nextClass = this.classifyChannel(baseName, existing.sourceCategory);
      for (const c of nextClass.categories) {
        if (c !== this.rules.unclassifiedCategory.slug && !existing.categories.includes(c)) {
          existing.categories.push(c);
        }
      }
      if (existing.categories.length > 1) {
        existing.categories = existing.categories.filter(c => c !== this.rules.unclassifiedCategory.slug);
      }
      existing.primaryCategory = existing.categories[0] || this.rules.unclassifiedCategory.slug;
      return;
    }

    const classification = this.classifyChannel(baseName, input.sourceCategory);
    const quality = detectQuality(baseName);

    const rec: ChannelRecord = {
      id,
      rawName: input.rawName,
      name: baseName,
      baseName,
      normalizedName: normalizeForMatch(baseName),
      quality,
      brand: classification.brand,
      brandName: classification.brandName,
      categories: classification.categories,
      primaryCategory: classification.primaryCategory,
      countryId: input.countryId,
      countryName: input.countryName,
      logo: input.logo,
      poster: input.poster || input.logo,
      background: input.background || input.logo,
      source: input.source,
      sourceCategory: input.sourceCategory,
      variantCount: 1,
    };
    this.channelsById.set(id, rec);
  }

  private rebuildIndexes(): void {
    this.channelsByCategory.clear();
    const list = Array.from(this.channelsById.values());
    list.sort((a, b) => a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }));
    this.channelsList = list;

    for (const ch of list) {
      for (const catSlug of ch.categories) {
        const arr = this.channelsByCategory.get(catSlug) || [];
        arr.push(ch);
        this.channelsByCategory.set(catSlug, arr);
      }
    }

    const summaries: CategorySummary[] = [];
    for (const [slug, meta] of this.categoryMetaMap.entries()) {
      const channels = this.channelsByCategory.get(slug) || [];
      if (channels.length === 0) continue;
      const qualityBreakdown: Record<QualityTag, number> = { '4K': 0, FHD: 0, HD: 0, SD: 0, STANDARD: 0 };
      for (const ch of channels) {
        qualityBreakdown[ch.quality]++;
      }
      summaries.push({
        slug: meta.slug,
        name: meta.name,
        nameAr: meta.nameAr,
        kind: meta.kind,
        priority: meta.priority,
        channelCount: channels.length,
        qualityBreakdown,
      });
    }

    summaries.sort((a, b) => a.priority - b.priority || b.channelCount - a.channelCount);
    this.categoriesList = summaries;
  }

  public getRulesVersion(): string {
    return this.rules.version;
  }

  public getCategories(options?: { includeUnclassified?: boolean }): CategorySummary[] {
    const includeUnclassified = options?.includeUnclassified ?? true;
    return includeUnclassified
      ? this.categoriesList
      : this.categoriesList.filter(c => c.slug !== this.rules.unclassifiedCategory.slug);
  }

  public getCategoryMeta(slug: string): CategorySummary | null {
    return this.categoriesList.find(c => c.slug === slug) || null;
  }

  public getChannelById(id: string): ChannelRecord | null {
    return this.channelsById.get(id) || null;
  }

  public getChannelsByCategory(slug: string, options?: { search?: string; quality?: string; limit?: number; offset?: number }): {
    total: number;
    items: ChannelRecord[];
  } {
    let list = this.channelsByCategory.get(slug) || [];
    const q = normalizeForMatch(options?.search || '');
    const rawQ = (options?.search || '').trim().toLowerCase();
    const qualityFilter = (options?.quality || '').trim().toUpperCase();

    if (qualityFilter && qualityFilter !== 'ALL') {
      list = list.filter(ch => ch.quality === qualityFilter);
    }

    if (rawQ) {
      list = list.filter(ch =>
        ch.name.toLowerCase().includes(rawQ) ||
        (q && ch.normalizedName.includes(q)) ||
        (ch.brandName && ch.brandName.toLowerCase().includes(rawQ))
      );
    }

    const total = list.length;
    const offset = Math.max(0, options?.offset || 0);
    const limit = Math.max(1, Math.min(2000, options?.limit || 500));
    return {
      total,
      items: list.slice(offset, offset + limit),
    };
  }

  public searchAllChannels(query: string, limit = 150): ChannelRecord[] {
    const rawQ = (query || '').trim().toLowerCase();
    const q = normalizeForMatch(query || '');
    if (!rawQ) return [];
    const exact: ChannelRecord[] = [];
    const partial: ChannelRecord[] = [];
    for (const ch of this.channelsList) {
      const nameLower = ch.name.toLowerCase();
      if (nameLower.startsWith(rawQ)) exact.push(ch);
      else if (nameLower.includes(rawQ) || (q && ch.normalizedName.includes(q))) partial.push(ch);
    }
    return [...exact, ...partial].slice(0, limit);
  }

  public getAllChannelIdsForCategory(slug: string): string[] {
    return (this.channelsByCategory.get(slug) || []).map(ch => ch.id);
  }

  public resolveSelectedChannels(channelIds: string[]): ChannelRecord[] {
    const out: ChannelRecord[] = [];
    const seen = new Set<string>();
    for (const id of channelIds) {
      if (seen.has(id)) continue;
      const ch = this.channelsById.get(id);
      if (ch) {
        seen.add(id);
        out.push(ch);
      }
    }
    return out;
  }

  public groupClientChannelsByCategory(channelIds: string[], preferredOrder?: string[]): Array<{
    category: CategorySummary;
    channels: ChannelRecord[];
  }> {
    const selectedSet = new Set(channelIds);
    const map = new Map<string, ChannelRecord[]>();
    for (const id of selectedSet) {
      const ch = this.channelsById.get(id);
      if (!ch) continue;
      for (const catSlug of ch.categories) {
        if (!map.has(catSlug)) map.set(catSlug, []);
        map.get(catSlug)!.push(ch);
      }
    }

    // Build ordered categories: preferredOrder first, then summary order
    const orderIdx = new Map<string, number>();
    if (Array.isArray(preferredOrder)) {
      preferredOrder.forEach((slug, i) => orderIdx.set(slug, i));
    }

    const result: Array<{ category: CategorySummary; channels: ChannelRecord[] }> = [];
    for (const cat of this.categoriesList) {
      const channels = map.get(cat.slug);
      if (!channels || channels.length === 0) continue;
      channels.sort((a, b) => a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }));
      result.push({ category: cat, channels });
    }

    result.sort((a, b) => {
      const oa = orderIdx.has(a.category.slug) ? orderIdx.get(a.category.slug)! : Number.MAX_SAFE_INTEGER;
      const ob = orderIdx.has(b.category.slug) ? orderIdx.get(b.category.slug)! : Number.MAX_SAFE_INTEGER;
      if (oa !== ob) return oa - ob;
      return a.category.priority - b.category.priority;
    });

    return result;
  }

  public buildTaxonomyReport(): TaxonomyReport {
    const qualityBreakdown: Record<QualityTag, number> = { '4K': 0, FHD: 0, HD: 0, SD: 0, STANDARD: 0 };
    const unclassifiedSlug = this.rules.unclassifiedCategory.slug;
    let unclassifiedCount = 0;
    let multiCategoryChannels = 0;
    const unclassifiedSample: Array<{ id: string; name: string; countryId: string; sourceCategory?: string | null }> = [];

    for (const ch of this.channelsList) {
      qualityBreakdown[ch.quality]++;
      if (ch.categories.includes(unclassifiedSlug) && ch.categories.length === 1) {
        unclassifiedCount++;
        if (unclassifiedSample.length < 50) {
          unclassifiedSample.push({
            id: ch.id,
            name: ch.name,
            countryId: ch.countryId,
            sourceCategory: ch.sourceCategory,
          });
        }
      }
      if (ch.categories.length > 1) {
        multiCategoryChannels++;
      }
    }

    const total = this.channelsList.length;
    const classifiedCount = Math.max(0, total - unclassifiedCount);
    const coveragePct = total > 0 ? Number(((classifiedCount / total) * 100).toFixed(2)) : 0;

    return {
      generatedAt: new Date().toISOString(),
      rulesVersion: this.rules.version,
      totalRawEntries: this.stats.totalRawEntries,
      excludedEntries: this.stats.excludedEntries,
      totalUniqueChannels: total,
      duplicatesCollapsed: this.stats.duplicatesCollapsed,
      classifiedCount,
      unclassifiedCount,
      classificationCoveragePct: coveragePct,
      multiCategoryChannels,
      qualityBreakdown,
      categories: this.categoriesList.map(c => ({
        ...c,
        sampleChannels: (this.channelsByCategory.get(c.slug) || []).slice(0, 6).map(ch => ch.name),
      })),
      unclassifiedSample,
    };
  }
}

let singletonTaxonomy: ChannelTaxonomyService | null = null;
export function getTaxonomyService(): ChannelTaxonomyService {
  if (!singletonTaxonomy) {
    singletonTaxonomy = new ChannelTaxonomyService();
  }
  return singletonTaxonomy;
}
