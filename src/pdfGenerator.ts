import { Markup } from 'telegraf';
import { EXAM_TARGET_MAP, escHtml, getISTDate, normalizeSubject, shuffleQuestionOptions } from './config';
import { logEvent } from './db';
import { fetchQuestionsFast } from './fetcher';
import { generateQuestionsBatch } from './seeder';

export interface PaperBuyerMeta {
  name: string;
  userId: number;
  verifiedOnly?: boolean;
}

export const deliverOfflineTestPaper = async (
  bot: any,
  chatId: number,
  subject: string,
  buyer: PaperBuyerMeta,
  asTextOnly: boolean = false,
  wasFreeQuota: boolean = false
) => {
  const normSub = normalizeSubject(subject);
  const isMixed = normSub.startsWith('MIXED');
  let rows = await fetchQuestionsFast(chatId, normSub, 50, {
    preferPyq: true,
    verifiedOnly: buyer.verifiedOnly
  });

  if (rows.length < 10 && !buyer.verifiedOnly) {
    await generateQuestionsBatch(isMixed ? undefined : normSub, true);
    rows = await fetchQuestionsFast(chatId, normSub, 50, { preferPyq: true });
  }

  if (rows.length === 0) {
    return bot.telegram.sendMessage(
      chatId,
      `⏳ <b>${escHtml(normSub)}</b> के लिए अभी पर्याप्त प्रश्न उपलब्ध नहीं हैं। कृपया कुछ देर बाद पुनः प्रयास करें।`,
      { parse_mode: 'HTML' }
    );
  }

  const dateStr = getISTDate().toLocaleDateString('hi-IN');
  const examTarget = EXAM_TARGET_MAP[normSub] || 'All Competitive Exams';
  const watermarkText = `${buyer.name} • ID ${buyer.userId} • ${dateStr}`;
  const verifiedCount = rows.filter((q) => q.status === 'verified').length;

  const paperRows = rows.map((q) => {
    const sh = shuffleQuestionOptions(q);
    return {
      ...q,
      option_a: sh.opts[0],
      option_b: sh.opts[1],
      option_c: sh.opts[2],
      option_d: sh.opts[3],
      correct_option: sh.correctLetter
    };
  });

  let txtPaper = '============================================================\n';
  txtPaper += '        PROFESSOR OFFLINE TEST SERIES (MODEL PAPER)         \n';
  txtPaper += '============================================================\n';
  txtPaper += `Subject : ${normSub}  |  Target : ${examTarget}\n`;
  txtPaper += `Verified: ${verifiedCount}/${paperRows.length}  |  Licensed to: ${watermarkText}\n`;
  txtPaper += `Time    : 50 Mins   |  Max Marks : ${paperRows.length}  |  Negative : 1/4 (-0.25)\n`;
  txtPaper += '============================================================\n\n';

  paperRows.forEach((q, idx) => {
    txtPaper += `Q.${idx + 1}) [#${q.id}] [${q.topic || normSub}] ${q.question_text}\n`;
    txtPaper += `   (A) ${q.option_a}      (B) ${q.option_b}\n`;
    txtPaper += `   (C) ${q.option_c}      (D) ${q.option_d}\n\n`;
  });

  txtPaper += '\n============================================================\n';
  txtPaper += '              ANSWER KEY & DETAILED EXPLANATIONS            \n';
  txtPaper += '============================================================\n\n';
  paperRows.forEach((q, idx) => {
    txtPaper += `Q.${idx + 1}: (${q.correct_option}) -> ${q.explanation || 'व्याख्या उपलब्ध नहीं।'}\n`;
  });

  logEvent('paper_delivered', {
    chatId,
    userId: buyer.userId,
    subject: normSub,
    meta: { total: paperRows.length, verified: verifiedCount, format: asTextOnly ? 'txt' : 'a4_html', free: wasFreeQuota }
  });

  if (asTextOnly) {
    return bot.telegram.sendDocument(
      chatId,
      { source: Buffer.from(txtPaper, 'utf-8'), filename: `Editable_Paper_${normSub.replace(/\s+/g, '_')}.txt` },
      {
        caption: `📝 <b>Editable Text Format (${escHtml(normSub)})</b>\n🔎 Verified: ${verifiedCount}/${paperRows.length} | Licensed to ID ${buyer.userId}`,
        parse_mode: 'HTML'
      }
    );
  }

  let qHtml = '';
  let omrHtml = '';
  let ansHtml = '';
  paperRows.forEach((q, idx) => {
    const qNum = idx + 1;
    const vTag = q.status === 'verified' ? '<span class="v-badge">✓</span>' : '';
    qHtml += `<div class="q-block"><div class="q-title"><b>Q.${qNum}.</b> ${vTag} ${escHtml(q.question_text)} <span class="qid">#${q.id}</span></div>`;
    qHtml += `<div class="opts"><span>(A) ${escHtml(q.option_a)}</span><span>(B) ${escHtml(q.option_b)}</span><span>(C) ${escHtml(q.option_c)}</span><span>(D) ${escHtml(q.option_d)}</span></div></div>`;
    omrHtml += `<div class="omr-row"><b>${String(qNum).padStart(2, '0')}.</b> <span class="bub">A</span><span class="bub">B</span><span class="bub">C</span><span class="bub">D</span></div>`;
    ansHtml += `<div class="ans-row"><b>Q.${qNum}: (${escHtml(q.correct_option)})</b> — ${escHtml(q.explanation || 'व्याख्या उपलब्ध नहीं।')}</div>`;
  });

  const htmlContent = [
    '<!DOCTYPE html><html lang="hi"><head><meta charset="UTF-8">',
    `<title>A4 Question Paper - ${escHtml(normSub)}</title>`,
    '<style>',
    '@page { size: A4 portrait; margin: 10mm; }',
    'body { font-family: "Noto Sans Devanagari", Arial, sans-serif; font-size: 11.2px; color: #111; line-height: 1.38; margin: 0; padding: 12px; position: relative; }',
    '.wm { position: fixed; top: 45%; left: 50%; transform: translate(-50%,-50%) rotate(-32deg); font-size: 28px; color: rgba(0,0,0,0.06); white-space: nowrap; pointer-events: none; z-index: 0; font-weight: bold; }',
    '.content { position: relative; z-index: 1; }',
    '.no-print { text-align: center; background: #0f172a; color: #fff; padding: 12px; margin-bottom: 14px; border-radius: 8px; }',
    '.btn-print { background: #16a34a; color: #fff; border: none; padding: 10px 22px; font-size: 14px; font-weight: bold; border-radius: 6px; cursor: pointer; }',
    '@media print { .no-print { display: none !important; } body { padding: 0; } }',
    '.header { border: 2px solid #000; padding: 8px 12px; text-align: center; margin-bottom: 10px; }',
    '.header h1 { margin: 0; font-size: 17px; }',
    '.meta { display: flex; justify-content: space-between; font-weight: bold; border-top: 1px solid #000; margin-top: 6px; padding-top: 5px; font-size: 10.5px; }',
    '.student-box { border: 1px dashed #333; padding: 6px 10px; margin-bottom: 10px; display: flex; justify-content: space-between; font-size: 10.5px; }',
    '.paper-cols { column-count: 2; column-gap: 18px; column-rule: 1px solid #ccc; }',
    '.q-block { break-inside: avoid; margin-bottom: 8px; padding-bottom: 5px; border-bottom: 1px dotted #ddd; }',
    '.qid { color: #64748b; font-size: 9px; } .v-badge { color: #16a34a; font-weight: bold; }',
    '.opts { display: grid; grid-template-columns: 1fr 1fr; gap: 2px 8px; margin-top: 3px; font-size: 10.6px; }',
    '.page-break { page-break-before: always; margin-top: 20px; border-top: 2px solid #000; padding-top: 12px; }',
    '.omr-grid { display: grid; grid-template-columns: repeat(5, 1fr); gap: 8px; margin-top: 10px; }',
    '.omr-row { border: 1px solid #ccc; padding: 4px; text-align: center; border-radius: 4px; }',
    '.bub { display: inline-block; width: 16px; height: 16px; line-height: 16px; border: 1px solid #000; border-radius: 50%; margin: 0 2px; font-size: 9px; text-align: center; }',
    '.ans-cols { column-count: 2; column-gap: 16px; font-size: 10.3px; }',
    '.ans-row { break-inside: avoid; margin-bottom: 5px; }',
    '.footer-wm { margin-top: 14px; font-size: 9.5px; color: #475569; text-align: center; border-top: 1px solid #cbd5e1; padding-top: 5px; }',
    '</style></head><body>',
    `<div class="wm">LICENSED: ${escHtml(watermarkText)}</div>`,
    '<div class="content">',
    '<div class="no-print"><button class="btn-print" onclick="window.print()">🖨️ Save as A4 PDF / Print Paper</button><div style="margin-top:6px;font-size:12px;">बटन दबाकर A4 PDF सेव या प्रिंट करें (Devanagari Font Ready)</div></div>',
    '<div class="header"><h1>PROFESSOR COMPETITIVE EXAM MODEL QUESTION PAPER</h1>',
    `<div>Target Exams: ${escHtml(examTarget)}</div>`,
    `<div class="meta"><span>Subject: ${escHtml(normSub)}</span><span>Total: ${paperRows.length} Qs (✓ ${verifiedCount} Verified)</span><span>Time: 50 Mins</span><span>Negative: -1/4</span></div></div>`,
    `<div class="student-box"><span>Name: ________________________</span><span>Roll No: ______________</span><span>Date: ${escHtml(dateStr)}</span><span>Sign: _________</span></div>`,
    `<div class="paper-cols">${qHtml}</div>`,
    `<div class="footer-wm">Licensed Copy: ${escHtml(watermarkText)} • Wrong Question? Report via /reportq &lt;ID&gt;</div>`,
    `<div class="page-break"><h2 style="text-align:center;margin:0 0 8px 0;">OMR ANSWER SHEET (अभ्यर्थी उत्तर पत्रक)</h2><div class="omr-grid">${omrHtml}</div></div>`,
    `<div class="page-break"><h2 style="text-align:center;margin:0 0 8px 0;">ANSWER KEY &amp; EXPLANATIONS</h2><div class="ans-cols">${ansHtml}</div></div>`,
    '</div></body></html>'
  ].join('\n');

  const caption =
    (wasFreeQuota ? '🎁 <b>आपका 1st FREE A4 Printable Model Paper अनलॉक हो गया है!</b>\n' : '') +
    `📄 <b>A4 Watermarked Test Paper (${escHtml(normSub)})</b>\n` +
    '━━━━━━━━━━━━━━━━━━━━━\n' +
    `✅ <b>शामिल:</b> 2-Column ${paperRows.length} Questions + OMR + Answer Key\n` +
    `🔎 <b>Verified:</b> ${verifiedCount}/${paperRows.length} AI-Audited\n` +
    `🔐 <b>Watermark:</b> ${escHtml(watermarkText)}\n` +
    '🖨️ फाइल खोलकर ऊपर <b>Save as A4 PDF / Print</b> दबाएँ।';

  return bot.telegram.sendDocument(
    chatId,
    { source: Buffer.from(htmlContent, 'utf-8'), filename: `A4_Model_Paper_${normSub.replace(/\s+/g, '_')}.html` },
    {
      caption,
      parse_mode: 'HTML',
      ...Markup.inlineKeyboard([
        [Markup.button.callback('📝 Editable Text (.txt)', `pdf_txt_${normSub}`)],
        [Markup.button.callback('⚠️ Format Issue / Complaint', `pdf_comp_${normSub}`)]
      ])
    }
  );
};
