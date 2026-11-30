import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
  McpError,
  ErrorCode,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import sharp from 'sharp';
import { exportSchema } from '../../shared/document.js';
import {
  fields,
  projectFields,
  formTypes,
  kinds,
  projectSchema,
  rowSchema,
  entry,
  type SavedProject,
} from '../../shared/construction.js';
import { packagePlan } from '../../shared/readiness.js';
import { evaluateStandardRules, textFields, attachments } from '../../shared/standard-rules.js';
import { assess, type Card, type DocumentSet } from '../../shared/catalog.js';
import { setInput } from '../catalog-api.js';
import { modelInput } from '../models.js';
import { regionBox } from '../regions.js';
import { chunkSize, fileInput, type InputFile, type TransferFiles } from './files.js';

type Context = {
  base: string;
  authorization: string;
  grant: string;
  files: TransferFiles;
  signal: AbortSignal;
};
const definitions: Tool[] = [];
const operations = new Map<string, (input: unknown, ctx: Context) => Promise<unknown>>();
function tool<S extends z.ZodRawShape>(
  name: string,
  description: string,
  shape: S,
  mode: 'read' | 'write' | 'destructive',
  run: (input: z.infer<z.ZodObject<S>>, ctx: Context) => unknown,
) {
  const schema = z.strictObject(shape);
  const json = z.toJSONSchema(schema, { target: 'draft-7', io: 'input' });
  definitions.push({
    name,
    description,
    inputSchema: json as Tool['inputSchema'],
    annotations: { readOnlyHint: mode === 'read', destructiveHint: mode === 'destructive' },
  });
  operations.set(name, async (input, ctx) => {
    const parsed = schema.safeParse(input);
    if (!parsed.success) throw new McpError(ErrorCode.InvalidParams, z.prettifyError(parsed.error));
    return run(parsed.data, ctx);
  });
}
type ApiOptions = {
  method?: string;
  query?: Record<string, string | number | undefined>;
  json?: unknown;
  form?: FormData;
};
async function requestApi(ctx: Context, route: string, options: ApiOptions = {}) {
  const url = new URL(ctx.base + route);
  for (const [key, value] of Object.entries(options.query ?? {}))
    if (value !== undefined) url.searchParams.set(key, String(value));
  const headers = new Headers({ Authorization: ctx.authorization });
  if (options.json !== undefined) headers.set('Content-Type', 'application/json');
  const response = await fetch(url, {
    method: options.method ?? 'GET',
    headers,
    redirect: 'error',
    signal: ctx.signal,
    body: options.form ?? JSON.stringify(options.json),
  });
  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    throw new Error(`HTTP ${response.status}: ${error.message || error.error || response.statusText}`);
  }
  return response;
}
async function api(ctx: Context, route: string, options: ApiOptions = {}) {
  const response = await requestApi(ctx, route, options);
  if (
    !response.headers.has('content-disposition') &&
    response.headers.get('content-type')?.includes('application/json')
  )
    return response.json();
  return ctx.files.download(ctx.grant, response);
}
async function addFile(ctx: Context, form: FormData, key: string, file: InputFile) {
  form.append(key, await ctx.files.blob(ctx.grant, file), file.name);
}
async function upload(ctx: Context, route: string, key: string, file: InputFile, project?: string) {
  const form = new FormData();
  await addFile(ctx, form, key, file);
  return api(ctx, route, { method: 'POST', form, query: { project } });
}
const id = z.uuid();
const name = z.string().trim().min(1).max(120);
const project = name.optional().describe('Archive project name. Defaults to Общий.');
const offset = z.number().int().nonnegative().default(0);
const limit = z.number().int().min(1).max(100).default(25);
const version = z.number().int().positive().describe('Current project version returned by the server.');
const documentRef = {
  id,
  index: z.number().int().nonnegative().describe('Zero-based document index within the registry.'),
};
const page = z.number().int().positive().describe('One-based page of the original PDF.');
const doc = (a: { id: string; index: number }) => `/registry/${a.id}/documents/${a.index}`;
const construction = (id: string) => '/construction/' + id;
const registry = (id: string) => '/registry/' + id;
const getProject = async (ctx: Context, id: string): Promise<SavedProject> => api(ctx, construction(id));
const getCatalog = async (ctx: Context, project?: string): Promise<{ items: Card[]; sets: DocumentSet[] }> =>
  api(ctx, '/catalog', { query: { project } });

tool(
  'get_config',
  'Read recognition availability, supported MIME types and conversion limits.',
  {},
  'read',
  (_, c) => api(c, '/config'),
);
tool('get_models', 'Read the models used for OCR, regions and archive questions.', {}, 'read', (_, c) =>
  api(c, '/settings/models'),
);
tool(
  'set_models',
  'Replace model settings for the shared application.',
  modelInput.shape,
  'destructive',
  (a, c) => api(c, '/settings/models', { method: 'PUT', json: a }),
);
tool(
  'recognize_table',
  'Recognize a photo or PDF, export it to history and return editable tables.',
  { file: fileInput },
  'write',
  (a, c) => upload(c, '/recognize', 'image', a.file),
);
tool(
  'export_excel',
  'Export recognized or edited tables, including multiple documents, as an XLSX transfer.',
  exportSchema.shape,
  'read',
  (a, c) => api(c, '/export', { method: 'POST', json: a }),
);
tool(
  'list_history',
  'List conversions with pagination and total count.',
  { offset, limit: z.number().int().min(1).max(50).default(25) },
  'read',
  (a, c) => api(c, '/history', { query: a }),
);
tool('history_index', 'Read the full conversion history index.', {}, 'read', (_, c) =>
  api(c, '/history/index'),
);
tool(
  'get_history_file',
  'Download the original file or generated Excel workbook.',
  { id, kind: z.enum(['source', 'result']) },
  'read',
  (a, c) => api(c, `/history/${a.id}/${a.kind}`),
);
tool('delete_conversion', 'Delete a conversion and its stored files.', { id }, 'destructive', (a, c) =>
  api(c, '/history/' + a.id, { method: 'DELETE' }),
);

tool('list_registries', 'Read registry jobs, progress and queue statistics.', {}, 'read', (_, c) =>
  api(c, '/registry'),
);
tool(
  'create_registry',
  'Upload a PDF for background recognition and project package creation.',
  { project, file: fileInput },
  'write',
  (a, c) => upload(c, '/registry', 'pdf', a.file, a.project),
);
tool('get_registry', 'Read progress, errors and linked project/package of one job.', { id }, 'read', (a, c) =>
  api(c, registry(a.id)),
);
tool(
  'get_registry_file',
  'Download the original PDF or finished registry workbook.',
  { id, kind: z.enum(['source', 'result']) },
  'read',
  (a, c) => api(c, registry(a.id) + '/' + a.kind),
);
tool('retry_registry', 'Resume a failed registry using saved progress.', { id }, 'write', (a, c) =>
  api(c, registry(a.id) + '/retry', { method: 'POST' }),
);
tool(
  'reprocess_registry',
  'Start a new recognition run for a previously uploaded PDF.',
  { id },
  'write',
  (a, c) => api(c, registry(a.id) + '/reprocess', { method: 'POST' }),
);
tool(
  'retry_registry_package',
  'Retry creating the construction package from recognized documents.',
  { id },
  'write',
  (a, c) => api(c, registry(a.id) + '/package', { method: 'POST' }),
);
tool(
  'delete_registry',
  'Stop and remove the registry job and forget its catalogue index.',
  { id },
  'destructive',
  (a, c) => api(c, registry(a.id), { method: 'DELETE' }),
);
tool('get_document_pdf', 'Download the pages of a single recognized document.', documentRef, 'read', (a, c) =>
  api(c, doc(a) + '/pdf'),
);
tool(
  'get_scan_image',
  'Download a scanned page or a saved OCR region image.',
  {
    ...documentRef,
    page,
    region: z
      .string()
      .regex(/^[a-f0-9]{24}$/)
      .optional(),
  },
  'read',
  (a, c) => api(c, doc(a) + '/image', { query: { page: a.page, region: a.region } }),
);
class ScanPreview {
  constructor(readonly data: Buffer) {}
}
tool(
  'view_scan',
  'Display the scanned page or saved OCR region as an MCP image for visual comparison.',
  {
    ...documentRef,
    page,
    region: z
      .string()
      .regex(/^[a-f0-9]{24}$/)
      .optional(),
  },
  'read',
  async (a, c) => {
    const image = await requestApi(c, doc(a) + '/image', { query: { page: a.page, region: a.region } });
    return new ScanPreview(
      await sharp(Buffer.from(await image.arrayBuffer()))
        .resize({ width: 1800, height: 1800, fit: 'inside', withoutEnlargement: true })
        .jpeg()
        .toBuffer(),
    );
  },
);
tool(
  'get_scan_layout',
  'Read OCR words, coordinates, evidence and regions. Poll while pending or retry a failed scan.',
  { ...documentRef, page, poll: z.boolean().default(true), retry: z.boolean().default(false) },
  'write',
  (a, c) =>
    api(c, doc(a) + '/layout', { query: { page: a.page, poll: Number(a.poll), retry: Number(a.retry) } }),
);
tool(
  'recognize_region',
  'Read and save a seal, stamp or handwriting region. Coordinates range from 0 to 1000.',
  { ...documentRef, page, box: regionBox },
  'write',
  (a, c) => api(c, doc(a) + '/regions', { method: 'POST', query: { page: a.page }, json: a.box }),
);

tool(
  'list_catalog',
  'Search recognized cards by text, optionally only those needing review. Includes original source references.',
  { project, search: z.string().optional(), reviewOnly: z.boolean().default(false), offset, limit },
  'read',
  async (a, c) => {
    const { items } = await getCatalog(c, a.project);
    const query = a.search?.toLocaleLowerCase('ru') ?? '';
    const matches = items.filter(
      (card) =>
        (!a.reviewOnly || card.uncertain) &&
        Object.values(card).some((v) => typeof v === 'string' && v.toLocaleLowerCase('ru').includes(query)),
    );
    return { items: matches.slice(a.offset, a.offset + a.limit), total: matches.length };
  },
);
tool(
  'list_catalog_sets',
  'Read document sets, requirements and confirmed card IDs.',
  { project },
  'read',
  async (a, c) => (await getCatalog(c, a.project)).sets,
);
tool(
  'assess_catalog_set',
  'Check each requirement and list candidate cards using the application matching rules.',
  { project, id },
  'read',
  async (a, c) => {
    const { items, sets } = await getCatalog(c, a.project);
    const set = sets.find((s) => s.id === a.id);
    if (!set) throw new Error('Комплект не найден.');
    return set.requirements.map((required, i) => ({
      required,
      ...assess(required, items, set.confirmations[i]),
    }));
  },
);
tool(
  'create_catalog_set',
  'Create a set from requirements or copy requirements from an existing set.',
  { project, ...setInput.shape },
  'write',
  ({ project, ...body }, c) => api(c, '/catalog/sets', { method: 'POST', query: { project }, json: body }),
);
tool(
  'confirm_catalog_match',
  'Confirm a matching card for a zero-based requirement position. Pass null to clear.',
  {
    project,
    id,
    position: z.number().int().nonnegative(),
    card: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .nullable(),
  },
  'destructive',
  ({ project, ...body }, c) => api(c, '/catalog/confirm', { method: 'POST', query: { project }, json: body }),
);
tool(
  'ask_catalog',
  'Ask the archive model a question about a project and return answers with evidence.',
  { project, question: z.string().min(3).max(1000) },
  'write',
  (a, c) =>
    api(c, '/catalog/ask', { method: 'POST', query: { project: a.project }, json: { question: a.question } }),
);

tool('list_projects', 'List construction projects with package and work counts.', {}, 'read', (_, c) =>
  api(c, '/construction'),
);
tool(
  'create_project',
  'Create a project with its first package and default forms.',
  { name, pack: name.optional() },
  'write',
  (a, c) => api(c, '/construction', { method: 'POST', json: a }),
);
tool(
  'get_project',
  'Read all project settings, typed rows, links, file names and current version.',
  { id },
  'read',
  (a, c) => getProject(c, a.id),
);
tool(
  'project_fields',
  'Describe editable fields, links and standard rule targets.',
  { kind: z.enum(kinds).optional() },
  'read',
  (a) => ({ projectFields, fields: a.kind ? fields[a.kind] : fields, formTypes, textFields, attachments }),
);
tool(
  'list_project_entries',
  'Search or page through acts, people, materials, templates, standards, packages and attachments.',
  { id, kind: z.enum(kinds).optional(), search: z.string().default(''), offset, limit },
  'read',
  async (a, c) => {
    const p = await getProject(c, a.id);
    const rows = p.rows.filter(
      (r) =>
        (!a.kind || r.kind === a.kind) &&
        Object.values(r.v).some((v) => v.toLocaleLowerCase('ru').includes(a.search.toLocaleLowerCase('ru'))),
    );
    return { version: p.version, rows: rows.slice(a.offset, a.offset + a.limit), total: rows.length };
  },
);
tool(
  'project_readiness',
  'Read package readiness, act checklists, missing originals and applicable standard rule effects.',
  { id, pack: id.optional() },
  'read',
  async (a, c) => {
    const p = await getProject(c, a.id),
      byId = new Map(p.rows.map((r) => [r.id, r]));
    return packagePlan(p.rows)
      .filter((plan) => !a.pack || plan.pack.id === a.pack)
      .map((plan) => ({
        ...plan,
        steps: plan.steps.map((step) => {
          const rules = evaluateStandardRules(step.work, byId);
          return {
            ...step,
            rules: {
              ...rules,
              changes: Object.fromEntries(
                [...rules.changes].map(([key, v]) => [
                  key,
                  {
                    ...v,
                    sources: [...v.sources],
                    additions: [...v.additions],
                    replacements: [...v.replacements],
                  },
                ]),
              ),
            },
          };
        }),
      }));
  },
);
tool(
  'import_project',
  'Import an Excel construction workbook, optionally supplying DOCX form templates.',
  {
    file: fileInput,
    pack: name.optional(),
    includeNotes: z.boolean().default(false),
    hidden: fileInput.optional(),
    structure: fileInput.optional(),
    incoming: fileInput.optional(),
  },
  'write',
  async (a, c) => {
    const form = new FormData();
    if (a.pack) form.append('pack', a.pack);
    form.append('includeNotes', String(a.includeNotes));
    await addFile(c, form, 'file', a.file);
    for (const key of ['hidden', 'structure', 'incoming'] as const)
      if (a[key]) await addFile(c, form, key, a[key]);
    return api(c, '/construction/import', { method: 'POST', form });
  },
);
tool(
  'parse_certificate',
  'Extract certificate fields from an uploaded file.',
  { file: fileInput },
  'read',
  (a, c) => upload(c, '/construction/parse-certificate', 'file', a.file),
);
tool(
  'save_project',
  'Replace the complete project at its current version. Include all rows and links. Optionally attach up to four originals atomically.',
  {
    id,
    version,
    project: projectSchema.optional(),
    files: z
      .array(z.object({ entry: id, file: fileInput }))
      .min(1)
      .max(4)
      .optional(),
  },
  'destructive',
  async (a, c) => {
    if (!a.files) {
      if (!a.project) throw new Error('Укажите проект или файлы.');
      return api(c, construction(a.id), { method: 'PUT', json: { version: a.version, project: a.project } });
    }
    const form = new FormData();
    form.append('version', String(a.version));
    if (a.project) form.append('project', JSON.stringify(a.project));
    for (const { entry, file } of a.files) {
      form.append('entry', entry);
      await addFile(c, form, 'file', file);
    }
    return api(c, construction(a.id), { method: 'PUT', form });
  },
);
tool(
  'edit_project_entry',
  'Create or update one project row, including links and standard rules. Supply an existing entry ID to edit. Fields and link keys are merged.',
  {
    id,
    version,
    entryId: id.optional(),
    kind: z.enum(kinds),
    values: rowSchema.shape.v,
    links: rowSchema.shape.links.optional(),
    rules: rowSchema.shape.rules,
    detachOriginal: z.boolean().default(false),
  },
  'destructive',
  async (a, c) => {
    const p = await getProject(c, a.id);
    if (p.version !== a.version) throw new Error('Версия проекта изменилась.');
    const row = a.entryId ? p.rows.find((r) => r.id === a.entryId) : entry(a.kind, {});
    if (!row || row.kind !== a.kind) throw new Error('Запись не найдена.');
    row.v = { ...row.v, ...a.values };
    row.links = { ...row.links, ...a.links };
    if (a.rules) row.rules = a.rules;
    if (a.detachOriginal) delete row.file;
    if (!a.entryId) p.rows.push(row);
    const saved = await api(c, construction(a.id), {
      method: 'PUT',
      json: { version: a.version, project: p },
    });
    return { version: saved.version, row };
  },
);
tool(
  'delete_project_entry',
  'Remove one project row. The application validates remaining references before committing.',
  { id, version, entryId: id },
  'destructive',
  async (a, c) => {
    const p = await getProject(c, a.id);
    if (!p.rows.some((row) => row.id === a.entryId)) throw new Error('Запись не найдена.');
    const saved = await api(c, construction(a.id), {
      method: 'PUT',
      json: { version: a.version, project: { v: p.v, rows: p.rows.filter((row) => row.id !== a.entryId) } },
    });
    return { version: saved.version };
  },
);
tool(
  'update_project_settings',
  'Update project details, numbering, signatory details and reporting preferences. Other fields are preserved.',
  { id, version, values: projectSchema.shape.v },
  'destructive',
  async (a, c) => {
    const p = await getProject(c, a.id);
    const saved = await api(c, construction(a.id), {
      method: 'PUT',
      json: { version: a.version, project: { v: { ...p.v, ...a.values }, rows: p.rows } },
    });
    return { version: saved.version, values: saved.v };
  },
);
tool(
  'get_project_file',
  'Download an attached original or built-in DOCX template.',
  { id, entry: id },
  'read',
  (a, c) => api(c, construction(a.id) + '/file/' + a.entry),
);
tool(
  'export_incoming',
  'Generate an incoming inspection report from the selected template.',
  { id, template: id },
  'read',
  (a, c) => api(c, construction(a.id) + '/incoming/' + a.template),
);
tool(
  'export_package',
  'Generate the package ZIP with acts, registry and originals. An empty selection includes all works.',
  { id, pack: id, selected: z.array(id).max(5000).default([]) },
  'read',
  ({ id, ...body }, c) => api(c, construction(id) + '/report', { method: 'POST', json: body }),
);

tool(
  'upload_file_chunk',
  'Stage a large file. Omit fileId for the first chunk at offset 0, then append at the returned size. Pass the final fileId and total size to an upload tool.',
  { fileId: id.optional(), offset, base64: z.base64().max((chunkSize * 4) / 3) },
  'write',
  (a, c) => c.files.upload(c.grant, a.fileId, a.offset, a.base64),
);
tool(
  'read_file_chunk',
  'Read a binary transfer. Decode base64 and repeat from nextOffset until eof.',
  {
    fileId: id,
    offset,
    length: z
      .number()
      .int()
      .min(1)
      .max(chunkSize)
      .default(24 * 1024),
  },
  'read',
  (a, c) => c.files.read(c.grant, a.fileId, a.offset, a.length),
);

export function toolServer(context: Omit<Context, 'signal'>) {
  const server = new Server(
    { name: 'documents-converter', version: '1.0.0' },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: definitions }));
  server.setRequestHandler(CallToolRequestSchema, async (req, { signal }) => {
    const operation = operations.get(req.params.name);
    if (!operation) throw new McpError(ErrorCode.InvalidParams, 'Unknown tool');
    try {
      const value = await operation(req.params.arguments ?? {}, { ...context, signal });
      if (value instanceof ScanPreview)
        return { content: [{ type: 'image', mimeType: 'image/jpeg', data: value.data.toString('base64') }] };
      return { content: [{ type: 'text', text: JSON.stringify(value) }] };
    } catch (error) {
      if (error instanceof McpError) throw error;
      const message = error instanceof Error && !('path' in error) ? error.message : 'Файл недоступен.';
      return { isError: true, content: [{ type: 'text', text: message }] };
    }
  });
  return server;
}
