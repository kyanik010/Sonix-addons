const fs = require('fs');
const path = require('path');

function main() {
  const { getTaxonomyService } = require('../dist/channels/taxonomy');
  const report = getTaxonomyService().buildTaxonomyReport();

  const lines = [
    '# تقرير تصنيف مكتبة قنوات SONIX (Taxonomy Report)',
    '',
    `- **إصدار القواعد**: \`${report.rulesVersion}\``,
    `- **إجمالي السجلات الخام المقروءة**: ${report.totalRawEntries}`,
    `- **السجلات المستبعدة (مثل Eventi Live المؤقتة)**: ${report.excludedEntries}`,
    `- **القنوات الفريدة بعد طيّ التكرارات المتطابقة**: ${report.totalUniqueChannels}`,
    `- **التكرارات المطوية داخل نفس الدولة والاسم**: ${report.duplicatesCollapsed}`,
    `- **القنوات المصنفة**: ${report.classifiedCount} (${report.classificationCoveragePct}%)`,
    `- **القنوات ضمن تصنيف المراجعة (Unclassified)**: ${report.unclassifiedCount}`,
    `- **القنوات المنتمية لأكثر من تصنيف (شبكة + تصنيف عام)**: ${report.multiCategoryChannels}`,
    '',
    '## توزيع الجودات (Quality Variants)',
    '',
    `| الجودة | العدد |`,
    `|---|---|`,
    ...Object.entries(report.qualityBreakdown).map(([q, c]) => `| ${q} | ${c} |`),
    '',
    '## جدول التصنيفات والشبكات',
    '',
    '| المعرف (Slug) | التصنيف | النوع | عدد القنوات | أمثلة |',
    '|---|---|---|---:|---|',
    ...report.categories.map(c =>
      `| \`${c.slug}\` | ${c.name} (${c.nameAr}) | ${c.kind} | ${c.channelCount} | ${c.sampleChannels.slice(0, 3).join('، ')} |`
    ),
    '',
    '## عينة من القنوات غير المصنفة (Unclassified Review Sample)',
    '',
    ...report.unclassifiedSample.slice(0, 20).map(u => `- \`${u.name}\` (${u.countryId})`),
    '',
  ];

  const outPath = path.resolve(__dirname, '..', 'docs', 'TAXONOMY_REPORT.md');
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, lines.join('\n'), 'utf8');
  console.log('[taxonomy-report] Wrote', outPath, `(${report.totalUniqueChannels} unique channels, ${report.classificationCoveragePct}% classified)`);
}

main();
