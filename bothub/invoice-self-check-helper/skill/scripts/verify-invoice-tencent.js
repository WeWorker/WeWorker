// 腾讯云发票状态核验（VatInvoiceVerifyNew），由发票自查助手的 Skill 调用：
//   node "<Skill 目录>/scripts/verify-invoice-tencent.js" "<批次 JSON 文件>"
// 批次文件是 JSON 数组（≤20 张），每项 { InvoiceNo, InvoiceDate, Amount? }；每张输出一行 JSON。路径必填。
const fs = require('node:fs');
const crypto = require('node:crypto');
const secretId = {{tencentIdLiteral}};
const secretKey = {{tencentKeyLiteral}};
const sha256 = (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');
const hmac = (key, msg) => crypto.createHmac('sha256', key).update(msg, 'utf8').digest();
const formatDate = (s) => {
  const d = String(s || '').replace(/[^0-9]/g, '');
  return d.length === 8 ? `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}` : String(s || '').trim();
};
async function verifyInvoiceTencent(input) {
  const invoiceNo = String(input.InvoiceNo || '').trim();
  if (!/^\d{20}$/.test(invoiceNo)) return { invoiceNo, skipped: true, reason: '非20位数电票' };
  const payload = JSON.stringify({
    InvoiceNo: invoiceNo,
    InvoiceDate: formatDate(input.InvoiceDate),
    ...(input.Amount ? { Amount: String(input.Amount).trim() } : {}),
  });
  const host = 'ocr.tencentcloudapi.com';
  const service = 'ocr';
  const action = 'VatInvoiceVerifyNew';
  const timestamp = Math.floor(Date.now() / 1000);
  const date = new Date(timestamp * 1000).toISOString().slice(0, 10);
  const contentType = 'application/json; charset=utf-8';
  const canonicalHeaders = `content-type:${contentType}\nhost:${host}\nx-tc-action:${action.toLowerCase()}\n`;
  const signedHeaders = 'content-type;host;x-tc-action';
  const canonicalRequest = ['POST', '/', '', canonicalHeaders, signedHeaders, sha256(payload)].join('\n');
  const credentialScope = `${date}/${service}/tc3_request`;
  const stringToSign = ['TC3-HMAC-SHA256', String(timestamp), credentialScope, sha256(canonicalRequest)].join('\n');
  const kDate = hmac(`TC3${secretKey}`, date);
  const kService = hmac(kDate, service);
  const kSigning = hmac(kService, 'tc3_request');
  const signature = crypto.createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex');
  const res = await fetch(`https://${host}/`, {
    method: 'POST',
    headers: {
      'Content-Type': contentType,
      'X-TC-Action': action,
      'X-TC-Version': '2018-11-19',
      'X-TC-Timestamp': String(timestamp),
      'X-TC-Region': 'ap-guangzhou',
      Authorization: `TC3-HMAC-SHA256 Credential=${secretId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    },
    body: payload,
  });
  const json = await res.json();
  const resp = json.Response || {};
  return {
    invoiceNo,
    httpStatus: res.status,
    errorCode: resp.Error?.Code || '',
    errorMessage: resp.Error?.Message || '',
    stateCode: resp.Invoice?.StateCode ?? '',
    sellerName: resp.Invoice?.SellerName || '',
    total: resp.Invoice?.Total || '',
  };
}
const [source] = process.argv.slice(2);
if (!source) {
  console.error('用法：node verify-invoice-tencent.js <批次 JSON 文件>');
  process.exit(1);
}
(async () => {
  const batch = JSON.parse(fs.readFileSync(source, 'utf8'));
  for (const item of batch) console.log(JSON.stringify(await verifyInvoiceTencent(item)));
})().catch((error) => {
  console.error(`核验中断：${error?.message || error}`);
  process.exit(1);
});
