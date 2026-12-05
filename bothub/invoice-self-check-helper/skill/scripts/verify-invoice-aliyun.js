// 阿里云发票状态核验（VerifyVATInvoice），由发票自查助手的 Skill 调用：
//   node "<Skill 目录>/scripts/verify-invoice-aliyun.js" "<批次 JSON 文件>"
// 批次文件是 JSON 数组（≤20 张），每项 { InvoiceNo, InvoiceDate, InvoiceSum? }；每张输出一行 JSON。路径必填。
const fs = require('node:fs');
const crypto = require('node:crypto');
const akId = {{aliyunIdLiteral}};
const akSecret = {{aliyunSecretLiteral}};
const enc = (s) => encodeURIComponent(String(s)).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
const sha256 = (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');
async function verifyInvoice(input) {
  const invoiceNo = String(input.InvoiceNo || '').trim();
  if (!/^\d{20}$/.test(invoiceNo)) return { invoiceNo, skipped: true, reason: '非20位数电票' };
  const params = {
    InvoiceNo: invoiceNo,
    InvoiceDate: String(input.InvoiceDate || '').replace(/-/g, '').trim(),
    ...(input.InvoiceSum ? { InvoiceSum: String(input.InvoiceSum).trim() } : {}),
  };
  const qs = Object.keys(params).sort().map((k) => `${enc(k)}=${enc(params[k])}`).join('&');
  const host = 'ocr-api.cn-hangzhou.aliyuncs.com';
  const bodyHash = sha256('');
  const headers = {
    host,
    'x-acs-action': 'VerifyVATInvoice',
    'x-acs-content-sha256': bodyHash,
    'x-acs-date': new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    'x-acs-signature-nonce': crypto.randomUUID(),
    'x-acs-version': '2021-07-07',
  };
  const keys = Object.keys(headers).sort();
  const canonicalHeaders = keys.map((k) => `${k}:${headers[k]}\n`).join('');
  const signedHeaders = keys.join(';');
  const canonicalRequest = ['POST', '/', qs, canonicalHeaders, signedHeaders, bodyHash].join('\n');
  const stringToSign = `ACS3-HMAC-SHA256\n${sha256(canonicalRequest)}`;
  const signature = crypto.createHmac('sha256', akSecret).update(stringToSign, 'utf8').digest('hex');
  const res = await fetch(`https://${host}/?${qs}`, {
    method: 'POST',
    headers: {
      ...headers,
      Authorization: `ACS3-HMAC-SHA256 Credential=${akId},SignedHeaders=${signedHeaders},Signature=${signature}`,
    },
  });
  const json = await res.json();
  const data = typeof json.Data === 'string' && json.Data ? JSON.parse(json.Data) : (json.Data || null);
  return {
    invoiceNo: params.InvoiceNo,
    httpStatus: res.status,
    code: json.Code || data?.code || '',
    message: json.Message || data?.message || '',
    invalidMark: data?.data?.invalidMark ?? data?.invalidMark ?? '',
    cyjgxx: data?.data?.cyjgxx ?? data?.cyjgxx ?? '',
  };
}
const [source] = process.argv.slice(2);
if (!source) {
  console.error('用法：node verify-invoice-aliyun.js <批次 JSON 文件>');
  process.exit(1);
}
(async () => {
  const batch = JSON.parse(fs.readFileSync(source, 'utf8'));
  for (const item of batch) console.log(JSON.stringify(await verifyInvoice(item)));
})().catch((error) => {
  console.error(`核验中断：${error?.message || error}`);
  process.exit(1);
});
