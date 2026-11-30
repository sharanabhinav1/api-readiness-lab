'use strict';

const httpMethods = new Set(['GET','POST','PUT','PATCH','DELETE','HEAD','OPTIONS','TRACE']);
const present = value => value !== undefined && value !== null && value !== '';

function parseCsv(text) {
  const rows = []; let row = [], field = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i+1] === '"') { field += '"'; i++; }
      else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"' && field === '') quoted = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i+1] === '\n') i++;
      rows.push([...row, field]); row = []; field = '';
    } else field += c;
  }
  if (quoted) throw Error('CSV has an unclosed quote. Double any quotes inside the payload cell.');
  if (row.length || field) rows.push([...row, field]);
  const header = (rows.shift() || []).map(x => x.trim().toLowerCase());
  if (!header.some(x => ['endpoint','mock_endpoint','url'].includes(x))) {
    throw Error('CSV needs an endpoint column. Download the sample CSV to see the format.');
  }
  return rows.filter(r => r.some(present)).map((r,i) => {
    if (r.length !== header.length) throw Error(`CSV row ${i+2} has the wrong number of columns. Quote JSON payloads.`);
    return Object.fromEntries(header.map((key,j) => [key, r[j]]));
  });
}

function importApiList(text, filename) {
  text = text.replace(/^\uFEFF/, '');
  const isCsv = /\.csv$/i.test(filename);
  const parsed = isCsv ? parseCsv(text) : JSON.parse(text);
  const rows = Array.isArray(parsed) ? parsed : parsed?.apis;
  if (!Array.isArray(rows) || !rows.length) throw Error('Provide a nonempty JSON array, an object with an apis array, or a CSV.');
  return rows.map((row, i) => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) throw Error(`API row ${i+1} must be an object.`);
    const endpoint = String(row.mock_endpoint || row.endpoint || row.url || '').trim();
    if (!endpoint) throw Error(`API row ${i+1} needs a mock endpoint URL or path.`);
    const method = String(row.method || 'POST').trim().toUpperCase();
    if (!httpMethods.has(method)) throw Error(`API row ${i+1}: unsupported HTTP method ${method}.`);
    let payload = row.payload ?? row.payload_json ?? row.sample_payload ?? null;
    if (typeof payload === 'string' && (isCsv || typeof row.payload !== 'string')) {
      try { payload = payload.trim() ? JSON.parse(payload) : null; }
      catch { throw Error(`API row ${i+1} has invalid JSON in its sample payload.`); }
    }
    return {name:String(row.name || row.api_name || row.api_id || `API ${i+1}`), method, endpoint, payload};
  });
}

function resolve(doc, value, seen = new Set()) {
  const ref = value?.$ref;
  if (typeof ref !== 'string') return value;
  if (!ref.startsWith('#/') || seen.has(ref)) return undefined;
  seen.add(ref);
  const node = ref.slice(2).split('/').reduce((o,k) => {
    k = k.replace(/~1/g, '/').replace(/~0/g, '~');
    return o && Object.hasOwn(o,k) ? o[k] : undefined;
  }, doc);
  return resolve(doc, node, seen);
}

function schemaExample(doc, schema, depth = 0) {
  if (depth > 8) return undefined;
  schema = resolve(doc, schema);
  if (!schema || typeof schema !== 'object') return undefined;
  for (const k of ['example','default']) if (Object.hasOwn(schema,k)) return schema[k];
  if (Array.isArray(schema.examples) && schema.examples.length) return schema.examples[0];
  if (Array.isArray(schema.enum) && schema.enum.length) return schema.enum[0];
  if (schema.properties) {
    const examples = Object.entries(schema.properties).map(([name,value]) => [name,schemaExample(doc,value,depth+1)]);
    const defined = examples.filter(([,value]) => value !== undefined);
    return defined.length ? Object.fromEntries(defined) : undefined;
  }
  return undefined;
}

function bodyExample(doc, operation, path) {
  const content = resolve(doc,operation.requestBody)?.content || {};
  const media = content['application/json'] || Object.entries(content).find(([type]) => type.endsWith('+json'))?.[1];
  if (media) {
    if (Object.hasOwn(media,'example')) return media.example;
    for (const candidate of Object.values(media.examples || {})) {
      const example = resolve(doc, candidate);
      if (example && Object.hasOwn(example,'value')) return example.value;
    }
    return schemaExample(doc,media.schema) ?? null;
  }
  const parameters = [...(operation.parameters || []), ...(path.parameters || [])];
  const body = parameters.map(p => resolve(doc,p)).find(p => p?.in === 'body');
  return schemaExample(doc,body?.schema) ?? null;
}

function importSwagger(text) {
  let doc;
  try { doc = JSON.parse(text.replace(/^\uFEFF/, '')); }
  catch { throw Error('Use a Swagger/OpenAPI JSON export. YAML files are not supported.'); }
  if (!(doc?.swagger === '2.0' || /^3\./.test(doc?.openapi || '')) || !doc.paths || typeof doc.paths !== 'object') {
    throw Error('Expected Swagger 2.0 or OpenAPI 3.x JSON with a paths section.');
  }
  const rows = [];
  const v2Base = doc.host ? `${doc.schemes?.[0] || 'https'}://${doc.host}${doc.basePath || ''}` : doc.basePath || '';
  for (const [route, rawPath] of Object.entries(doc.paths)) {
    if (!route.startsWith('/')) continue;
    const path = resolve(doc,rawPath);
    if (!path || typeof path !== 'object') continue;
    for (const [key, op] of Object.entries(path)) {
      const method = key.toUpperCase();
      if (!httpMethods.has(method) || !op || typeof op !== 'object') continue;
      const server = (op.servers || path.servers || doc.servers)?.[0];
      const base = typeof server?.url === 'string'
        ? server.url.replace(/\{([^}]+)\}/g,(match,name) => server.variables?.[name]?.default ?? match)
        : v2Base;
      rows.push({name:String(op.summary || op.operationId || `${method} ${route}`), method,
        endpoint:base.replace(/\/$/,'') + route, payload:bodyExample(doc,op,path)});
    }
  }
  if (!rows.length) throw Error('No API operations were found in the document.');
  return rows;
}

if (typeof module !== 'undefined') module.exports = {importApiList, importSwagger};
