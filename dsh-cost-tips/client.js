/**
 * dsh-cost-tips 客户端半边。
 * 入口：index.js（宿主）与 client.js（浏览器 bundle，见 package.json 的 dsh.client）。
 *
 * 职责：在宿主原版的两个 token 用量详情弹层里追加一行「花费」人民币费用：
 *   1. 对话 Turns 里「本轮用量」面板 —— <dl data-turn-usage-details>（TurnUsagePanel，createPortal 到 body）
 *   2. 输入框下方「用量」胶囊弹层 —— <dl data-session-stats-usage>（StatsPills 的 UsagePill）
 *
 * 为什么不改官方组件：
 *   - 两个弹层都是官方组件用 createPortal 直接渲染到 document.body 的，官方没有提供「弹层里加一行」
 *     的 slot（conversation.composer.dock 只能加/替换整个 pill，shadow 官方 usage pill 的 priority
 *     方向风险大，且无法覆盖 Turn 尾部那个不在 dock 里的弹层）。
 *   - 因此采用 DOM 注入：MutationObserver 监听 body 下出现/变化的 dl[data-turn-usage-details] /
 *     dl[data-session-stats-usage]，幂等在 dl 末尾追加 <dt>花费</dt><dd>¥x.xxxx</dd>。
 *   - 官方组件重渲染时 React 会重建 dl 的子节点、把我们的节点删掉；observer 在下一轮扫描时
 *     发现缺失会重新追加（幂等，按 data-cost-tips-line 标记识别我们自己的行）。
 *
 * 数据来源：
 *   - 弹层里官方 dt/dd 文本是最权威的数据源（就是用户看到的数字与 provider/model）。
 *     用 locale 词条表（中/英/日/西/法/德/俄/葡）按标签文本识别每一行，把数值解析成 token 桶。
 *     弹层里的数字是精确计数（官方 formatExactTokens，千分位分组），解析不会丢精度。
 *   - 价格表从宿主只读路由 GET /dsh-cost-tips/prices 取（同源，带内存缓存与重试）。
 *
 * 计价口径与宿主 src/pricing.js 完全一致（客户端是浏览器 bundle，不能 import 宿主模块）：
 *   cost = (uncachedInputTokens*input + cacheWriteTokens*cacheWrite
 *         + cacheReadTokens*cacheRead + outputTokens*output) / 1e6   （单位：元）
 *   价格表单位：元 / 百万 tokens；查找顺序：完整键（大小写不敏感）→ 通配键 → default；
 *   default 为 null 或缺失时返回 null（显示「未知」，绝不当作 0）。
 *
 * 多条路由（TurnTokenUsage.routes 多于一个）：
 *   官方弹层把多个 route 用 ", " 拼在一行，无法把各桶 token 拆分到每个模型。
 *   做法：取第一个 route 计算费用，并在 dd 的 title（悬停提示）里明确写出
 *   「多模型合计，按第一个模型单价估算」；不静默算错。找不到 route（routes 缺失）时同理按
 *   default 回退价，并在 title 说明「未标明模型，按默认价格估算」。
 */

window.__ModuleLoader__.load({
  // 宿主 client-module graph 以包名为键，必须等于 package.json 的 name。
  id: 'dsh-cost-tips',
  factory(require) {
    // 客户端不能 import @deepseek-ai/dsh-client-ui-*，只允许 build-time external 'react'。
    // 本插件实际上只做 DOM 注入，不渲染 React 节点，React 仅作防呆引用（保持契约）。
    void require;
    const PACKAGE_ID = 'dsh-cost-tips';
    const PRICES_URL = '/dsh-cost-tips/prices';

    // ---------------------------------------------------------------------
    // 1) 纯函数：计价与格式化（口径与宿主 src/pricing.js 一致）
    // ---------------------------------------------------------------------

    const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

    /** 把数字或数字字符串解析成有限的非负数；非法返回 null。 */
    function toPrice(value) {
      if (value === null || value === undefined || value === '') return null;
      const number = typeof value === 'number' ? value : Number(value);
      return Number.isFinite(number) && number >= 0 ? number : null;
    }

    /**
     * 规范化一条价格条目：四个计费桶必须齐全，缺一个视为无效。
     * @returns {{input:number, cacheRead:number, cacheWrite:number, output:number, source?:string, placeholder?:boolean} | null}
     */
    function normalizeEntry(entry) {
      if (!isObject(entry)) return null;
      const input = toPrice(entry.input);
      const cacheRead = toPrice(entry.cacheRead);
      const cacheWrite = toPrice(entry.cacheWrite);
      const output = toPrice(entry.output);
      if (input === null || cacheRead === null || cacheWrite === null || output === null) return null;
      const result = { input, cacheRead, cacheWrite, output };
      if (typeof entry.source === 'string') result.source = entry.source;
      if (entry.placeholder === true) result.placeholder = true;
      return result;
    }

    /** 兼容 { prices: {...} } 与直接条目对象两种布局。 */
    function entriesOf(raw) {
      if (!isObject(raw)) return {};
      return isObject(raw.prices) ? raw.prices : raw;
    }

    function defaultEntryOf(entries) {
      for (const key of Object.keys(entries)) {
        const lower = key.toLowerCase();
        if (lower === 'default' || lower === '$default') return entries[key];
      }
      return undefined;
    }

    /** 通配符匹配：pattern 中 * 与 ? 是通配符，其余按字面比较（不区分大小写）。 */
    function globMatch(pattern, value) {
      if (!pattern.includes('*') && !pattern.includes('?')) return false;
      const escaped = pattern
        .replace(/[.+^${}()|[\]\\]/g, '\\$&')
        .replace(/\*/g, '.*')
        .replace(/\?/g, '.');
      try {
        return new RegExp('^' + escaped + '$', 'i').test(value);
      } catch {
        return false;
      }
    }

    // 通配键优先级：provider/* (2) → */model (3) → */* (4)。
    function wildcardPriority(key) {
      const slash = key.indexOf('/');
      const hasProviderWild = slash <= 0 || /[*?]/.test(key.slice(0, slash));
      const modelPart = slash >= 0 ? key.slice(slash + 1) : key;
      const hasModelWild = /[*?]/.test(modelPart);
      if (hasProviderWild && hasModelWild) return 4;
      if (hasProviderWild) return 3;
      return 2;
    }

    /**
     * 查找价格条目：完整键 → 通配键 → default。找不到返回 null。
     * @returns {{input:number, cacheRead:number, cacheWrite:number, output:number, source?:string, placeholder?:boolean, matchedKey?:string} | null}
     */
    function resolvePrice(prices, provider, model) {
      const entries = entriesOf(prices);
      const rawProvider = typeof provider === 'string' ? provider.trim() : '';
      const rawModel = typeof model === 'string' ? model.trim() : '';
      const full = rawProvider && rawModel ? rawProvider + '/' + rawModel : '';
      const fullLower = full.toLowerCase();

      // 1) 完整键（不区分大小写）
      for (const key of Object.keys(entries)) {
        if (fullLower !== '' && key.toLowerCase() === fullLower) {
          const entry = normalizeEntry(entries[key]);
          if (entry) return Object.assign({}, entry, { matchedKey: key });
          break;
        }
      }

      // 2) 通配键：两边都要命中（精确或通配）
      if (rawProvider && rawModel) {
        const candidates = [];
        for (const key of Object.keys(entries)) {
          const lower = key.toLowerCase();
          if (lower === 'default' || lower === '$default') continue;
          const slash = key.indexOf('/');
          if (slash <= 0) continue;
          const keyProvider = key.slice(0, slash);
          const keyModel = key.slice(slash + 1);
          const providerHit = keyProvider === rawProvider || globMatch(keyProvider, rawProvider);
          const modelHit = keyModel === rawModel || globMatch(keyModel, rawModel);
          if (!providerHit || !modelHit) continue;
          candidates.push({ key, priority: wildcardPriority(key), literalLength: keyProvider.length + keyModel.length });
        }
        candidates.sort((a, b) => a.priority - b.priority || b.literalLength - a.literalLength);
        for (const candidate of candidates) {
          const entry = normalizeEntry(entries[candidate.key]);
          if (entry) return Object.assign({}, entry, { matchedKey: candidate.key });
        }
      }

      // 3) 默认回退：default 显式 null 表示「未配置就显示未知」。
      if (defaultEntryOf(entries) === null) return null;
      const fallback = defaultEntryOf(entries);
      const entry = normalizeEntry(fallback);
      return entry ? Object.assign({}, entry, { matchedKey: 'default' }) : null;
    }

    /**
     * 把 token 用量换算成人民币金额（元）。无价格返回 null，绝不返回 0 冒充已知费用。
     * @param {{uncachedInputTokens?:number, cacheReadTokens?:number, cacheWriteTokens?:number, outputTokens?:number}} usage
     * @param {{input:number, cacheRead:number, cacheWrite:number, output:number} | null | undefined} price
     * @returns {number | null}
     */
    function computeCost(usage, price) {
      if (!price || !isObject(usage)) return null;
      const pick = (value) => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0);
      const uncachedInput = pick(usage.uncachedInputTokens);
      const cacheRead = pick(usage.cacheReadTokens);
      const cacheWrite = pick(usage.cacheWriteTokens);
      const output = pick(usage.outputTokens);
      const priceOf = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : price.input);
      const total = uncachedInput * priceOf(price.input)
        + cacheWrite * priceOf(price.cacheWrite)
        + cacheRead * priceOf(price.cacheRead)
        + output * priceOf(price.output);
      return total / 1_000_000;
    }

    /** 非负金额四舍五入到指定小数位（整数缩放避免浮点尾差）。 */
    function roundFixed(amount, digits) {
      const scale = 10 ** digits;
      const rounded = Math.round((amount + Number.EPSILON) * scale) / scale;
      return rounded.toFixed(digits);
    }

    /**
     * 人民币金额格式化：
     *   - 常规 ¥0.0123（固定 4 位）
     *   - 极小非零（< 0.0001）显示 <¥0.0001
     *   - 恰好 0 显示 ¥0.0000
     *   - null/undefined/NaN/负数返回 null（调用方显示未知）
     */
    function formatCny(amount) {
      if (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0) return null;
      if (amount === 0) return '¥0.0000';
      if (amount < 0.0001) return '<¥0.0001';
      return '¥' + roundFixed(amount, 4);
    }

    /** 价格表响应 → 报价函数（provider, model, usage）→ { amount, text, price }。 */
    function createQuote(prices) {
      return function quote(provider, model, usage) {
        const price = resolvePrice(prices, provider, model);
        const amount = computeCost(usage, price);
        return { amount, text: formatCny(amount), price };
      };
    }

    // ---------------------------------------------------------------------
    // 2) 官方弹层 dt 标签的多语言表（与 dsh-client-ui-chat/src/client/locale.ts 对齐）
    //    title / model / cacheHit / input / cacheRead / cacheWrite / output
    // ---------------------------------------------------------------------

    const ROW_LABELS = {
      zh: {
        title: ['本轮用量'], model: ['提供方 / 模型'], cacheHit: ['缓存命中'],
        input: ['未缓存输入'], cacheRead: ['缓存读取'], cacheWrite: ['缓存写入'], output: ['输出'],
      },
      en: {
        title: ['Turn usage'], model: ['Provider / model'], cacheHit: ['Cache hit'],
        input: ['Uncached input'], cacheRead: ['Cached input'], cacheWrite: ['Cache write'], output: ['Output'],
      },
      ja: {
        title: ['ターンの使用量'], model: ['プロバイダー / モデル'], cacheHit: ['キャッシュヒット'],
        input: ['未キャッシュの入力'], cacheRead: ['キャッシュ済み入力'], cacheWrite: ['キャッシュ書き込み'], output: ['出力'],
      },
      es: {
        title: ['Uso del turno'], model: ['Proveedor / modelo'], cacheHit: ['Aciertos de caché'],
        input: ['Entrada sin caché'], cacheRead: ['Entrada en caché'], cacheWrite: ['escritura en caché'], output: ['Salida'],
      },
      fr: {
        title: ['Consommation du tour'], model: ['Fournisseur / modèle'], cacheHit: ['Taux de réussite du cache'],
        input: ['Entrée non mise en cache'], cacheRead: ['Entrée en cache'], cacheWrite: ['Écriture en cache'], output: ['Sortie'],
      },
      de: {
        title: ['Rundenverbrauch'], model: ['Anbieter / Modell'], cacheHit: ['Cache-Treffer'],
        input: ['Nicht zwischengespeicherte Eingabe'], cacheRead: ['Zwischengespeicherte Eingabe'], cacheWrite: ['Cache-Schreiben'], output: ['Ausgabe'],
      },
      ru: {
        title: ['Использование ресурсов за ход'], model: ['Поставщик/модель'], cacheHit: ['Попадание в кэш'],
        input: ['Некэшированный ввод'], cacheRead: ['Кэшированный ввод'], cacheWrite: ['Запись в кэш'], output: ['Выход'],
      },
      pt: {
        title: ['Uso do turno'], model: ['Provedor/modelo'], cacheHit: ['Acertos no cache'],
        input: ['Entrada sem cache'], cacheRead: ['Entrada em cache'], cacheWrite: ['Gravação em cache'], output: ['Saída'],
      },
    };

    /** 把标签文本归一化：去首尾空白、压缩空白、统一斜杠两侧。 */
    function normalizeLabel(text) {
      return String(text === null || text === undefined ? '' : text)
        .replace(/\u00a0/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .toLowerCase();
    }

    /** 标签字段名 → usage 桶字段名。 */
    const BUCKET_FIELD = {
      input: 'uncachedInputTokens',
      cacheRead: 'cacheReadTokens',
      cacheWrite: 'cacheWriteTokens',
      output: 'outputTokens',
    };

    // 预先构造：normalizeLabel 后的标签 → { field, lang } 的查找表
    const LABEL_INFO = (() => {
      const index = new Map();
      for (const lang of Object.keys(ROW_LABELS)) {
        for (const field of Object.keys(ROW_LABELS[lang])) {
          for (const raw of ROW_LABELS[lang][field]) {
            const key = normalizeLabel(raw);
            if (!index.has(key)) index.set(key, { field, lang });
          }
        }
      }
      return index;
    })();

    /**
     * 把「139,497 tok」「1 704 tok」「139.497 tok」之类的数字文本解析成整数。
     * 规则：从文本里抽取数字串，按 locale 千分位分组取最后一段匹配。
     * @param {string} text
     * @returns {number | null}
     */
    function parseTokenCount(text) {
      const source = String(text === null || text === undefined ? '' : text);
      // 先找带千分位的分组数字：1,234,567 / 1.234.567 / 1 234 567
      const grouped = source.match(/\d{1,3}(?:[,\s.\u00a0\u202f]\d{3})+/g);
      if (grouped && grouped.length > 0) {
        // 取最长（最靠右）的那个，避免把前后其它数字拼进来
        let best = '';
        for (const candidate of grouped) {
          if (candidate.length >= best.length) best = candidate;
        }
        const digits = best.replace(/[^\d]/g, '');
        if (digits !== '') {
          const value = Number(digits);
          if (Number.isFinite(value)) return value;
        }
      }
      // 退化为普通整数：取所有数字串里最长的那个
      const plain = source.match(/\d+/g);
      if (plain && plain.length > 0) {
        let best = '';
        for (const candidate of plain) {
          if (candidate.length >= best.length) best = candidate;
        }
        const value = Number(best);
        if (Number.isFinite(value)) return value;
      }
      return null;
    }

    /** 按分隔符拆分 route 文本（官方用 ", " 拼接多个 route）。 */
    function splitRoutes(text) {
      return String(text === null || text === undefined ? '' : text)
        .split(/[,，、;；\n]+/)
        .map((part) => part.trim())
        .filter((part) => part !== '');
    }

    /**
     * 解析一个官方的 <dl> 弹层，得到 model 路由与各桶 token 数。
     * 不依赖类名，只看 dt 文本（多语言表）与 dd 文本。
     * @param {Element} dl
     * @returns {{ routes: Array<{provider:string, model:string}>, usage: {uncachedInputTokens:number|null, cacheReadTokens:number|null, cacheWriteTokens:number|null, outputTokens:number|null}, hasAnyBucket: boolean }}
     */
    function parseUsageDl(dl) {
      const usage = {
        uncachedInputTokens: null,
        cacheReadTokens: null,
        cacheWriteTokens: null,
        outputTokens: null,
      };
      let routeText = '';
      let lang = null;
      if (dl && dl.children) {
        const children = dl.children;
        for (let i = 0; i + 1 < children.length; i += 1) {
          const dt = children[i];
          const dd = children[i + 1];
          if (!dt || !dd) continue;
          if (dt.tagName !== 'DT' || dd.tagName !== 'DD') continue;
          if (dt.getAttribute('data-cost-tips-line') === '1') continue; // 我们自己的行
          const label = normalizeLabel(dt.textContent);
          const match = LABEL_INFO.get(label);
          const field = match ? match.field : null;
          if (!field) continue;
          if (!lang && match && match.lang) lang = match.lang;
          if (field === 'model') {
            routeText = String(dd.textContent || '').trim();
            continue;
          }
          if (field === 'title' || field === 'cacheHit') continue;
          const value = parseTokenCount(dd.textContent);
          const bucketKey = BUCKET_FIELD[field];
          if (value !== null && value >= 0 && bucketKey) usage[bucketKey] = value;
        }
      }
      const routes = [];
      for (const part of splitRoutes(routeText)) {
        const slash = part.indexOf('/');
        if (slash <= 0) continue;
        routes.push({ provider: part.slice(0, slash).trim(), model: part.slice(slash + 1).trim() });
      }
      // 桶缺省视为 0（与官方 dl 的「有该行才显示」一致：缺行 = 0 或该模型没报告）
      const hasAnyBucket = usage.uncachedInputTokens !== null || usage.outputTokens !== null
        || usage.cacheReadTokens !== null || usage.cacheWriteTokens !== null;
      return { routes, usage, hasAnyBucket, lang };
    }

    /**
     * 由解析结果 + 价格表算出费用显示。
     * @param {{routes: Array<{provider:string, model:string}>, usage: object, hasAnyBucket: boolean}} parsed
     * @param {unknown} prices
     * @returns {{ text: string | null, title: string | null, route: {provider:string, model:string} | null, amount: number | null, price: object | null, note: string | null }}
     */
    function quoteParsedUsage(parsed, prices) {
      const first = parsed.routes.length > 0 ? parsed.routes[0] : null;
      const provider = first ? first.provider : '';
      const model = first ? first.model : '';
      const price = resolvePrice(prices, provider, model);
      const amount = computeCost(parsed.usage, price);
      const text = formatCny(amount);
      let note = null;
      if (!first) {
        note = parsed.routes.length === 1 ? null : '未标明模型（按默认价格估算）';
      } else if (parsed.routes.length > 1) {
        const names = parsed.routes.map((route) => route.provider + '/' + route.model).join(', ');
        note = '多模型合计，按第一个模型（' + names + '）的单价估算';
      }
      if (price && price.matchedKey === 'default') {
        note = (note ? note + '；' : '') + '该模型未单独配置单价，按 default 回退价估算';
      } else if (price && price.placeholder === true) {
        note = (note ? note + '；' : '') + '价格表为占位价，请按实际账单核对';
      }
      return {
        text,
        title: note,
        route: first,
        amount,
        price,
        note,
      };
    }

    // ---------------------------------------------------------------------
    // 3) 价格表加载：同源 fetch + 内存缓存 + 失败重试（不崩）
    // ---------------------------------------------------------------------

    const pricesState = {
      status: 'idle', // idle | loading | ready | failed
      prices: null, // 已解析的价格表对象（可直接传给 resolvePrice）
      attempts: 0,
      lastError: null,
    };
    const MAX_PRICE_FAILURES = 3;

    function fetchPrices() {
      if (pricesState.status === 'ready' && pricesState.prices) return Promise.resolve(pricesState.prices);
      if (pricesState.status === 'loading') return pricesState.promise;
      if (pricesState.attempts >= MAX_PRICE_FAILURES) return Promise.reject(pricesState.lastError || new Error('价格表加载失败次数过多'));
      pricesState.status = 'loading';
      pricesState.attempts += 1;
      const promise = fetch(PRICES_URL, { credentials: 'same-origin', cache: 'no-store' })
        .then((response) => {
          if (!response.ok) throw new Error('HTTP ' + response.status);
          return response.json();
        })
        .then((payload) => {
          if (!payload || payload.ok !== true || !isObject(payload.prices)) {
            throw new Error('价格表响应格式不正确');
          }
          pricesState.prices = payload.prices;
          pricesState.status = 'ready';
          pricesState.lastError = null;
          pricesState.promise = null;
          return payload.prices;
        })
        .catch((error) => {
          pricesState.status = 'failed';
          pricesState.lastError = error;
          pricesState.promise = null;
          throw error;
        });
      pricesState.promise = promise;
      return promise;
    }

    // ---------------------------------------------------------------------
    // 4) DOM 注入：MutationObserver + 幂等追加/更新 dt/dd
    // ---------------------------------------------------------------------

    const TURN_DL_SELECTOR = 'dl[data-turn-usage-details]';
    const SESSION_DL_SELECTOR = 'dl[data-session-stats-usage]';
    const LINE_MARK = 'data-cost-tips-line';
    const DT_SELECTOR = 'dt[' + LINE_MARK + ']';
    const DD_SELECTOR = 'dd[' + LINE_MARK + ']';
    const OBSERVE_OPTIONS = { childList: true, subtree: true, characterData: true };

    // 当前生效的 MutationObserver（apply 时创建，effect dispose 时清理）；applyLineToDl 会临时 pause 它
    let activeObserver = null;

    // 当前生效的注入文档单例（apply 时创建，effect dispose 时清理）
    let injector = null;

    /** 取当前生效的 UI 文案（按页面/弹层语言自适应，默认中文）。 */
    function uiText(dl) {
      // 优先看弹层自己的语言：官方弹层里 dt/dd 的文本就是本地化后的。
      const parsed = dl ? parseUsageDl(dl) : null;
      const lang = (parsed && parsed.lang) || currentLang();
      const strings = (lang && lang.startsWith('en')) ? {
        label: 'Cost', unknown: 'Unknown', loading: 'Calculating…',
      } : { label: '花费', unknown: '未知', loading: '计算中…' };
      return strings;
    }

    /** 页面当前语言：documentElement.lang，缺失时按 navigator.language，最后回退 zh。 */
    function currentLang() {
      try {
        if (typeof document !== 'undefined' && document.documentElement && document.documentElement.lang) {
          return String(document.documentElement.lang).toLowerCase();
        }
      } catch { /* ignore */ }
      try {
        if (typeof navigator !== 'undefined' && navigator.language) return String(navigator.language).toLowerCase();
      } catch { /* ignore */ }
      return 'zh';
    }

    /** 在 dl 的直接子节点里找带我们标记的 dt/dd（不用 :scope，兼容性更好）。 */
    function findDirectChild(dl, tagName, selector) {
      const children = dl.children;
      if (!children) return null;
      for (let i = 0; i < children.length; i += 1) {
        const node = children[i];
        if (node && node.tagName === tagName && node.hasAttribute && node.hasAttribute(LINE_MARK)) {
          return node;
        }
      }
      // 兼容老环境：有 querySelector 但没有 :scope —— 退化为 querySelectorAll 过滤直接子节点
      if (typeof dl.querySelectorAll === 'function') {
        try {
          const candidates = dl.querySelectorAll(selector);
          for (let i = 0; i < candidates.length; i += 1) {
            if (candidates[i].parentNode === dl) return candidates[i];
          }
        } catch { /* ignore */ }
      }
      return null;
    }

    /**
     * 一行的插入：找到/创建我们的 dt、dd 并写到 dl 末尾（幂等，先暂停 observer）。
     * @returns {boolean} 是否成功插入/更新
     */
    function applyLineToDl(dl) {
      if (!dl || !dl.children) return false;
      // 先暂停 observer，避免我们自己 append/改文本触发回调
      if (activeObserver) activeObserver.disconnect();
      let observerPaused = Boolean(activeObserver);

      const finish = (result) => {
        if (observerPaused) {
          try {
            if (activeObserver) {
              const root = (dl.ownerDocument && dl.ownerDocument.body) || document.body;
              if (root) activeObserver.observe(root, OBSERVE_OPTIONS);
            }
          } catch { /* ignore */ }
        }
        return result;
      };

      try {
        const parsed = parseUsageDl(dl);
        const prices = pricesState.status === 'ready' ? pricesState.prices : null;

        // 找到/创建我们的 dt 与 dd（按直接子节点匹配，兼容没有 :scope 的环境）
        let dt = findDirectChild(dl, 'DT', DT_SELECTOR);
        let dd = findDirectChild(dl, 'DD', DD_SELECTOR);
        const texts = uiText(dl);
        if (!dt) {
          dt = dl.ownerDocument.createElement('dt');
          dt.setAttribute(LINE_MARK, '1');
          dt.textContent = texts.label;
          dl.appendChild(dt);
        }
        if (!dd) {
          dd = dl.ownerDocument.createElement('dd');
          dd.setAttribute(LINE_MARK, '1');
          dl.appendChild(dd);
        }
        // 确保顺序是紧挨在一起的 dt,dd 且在 dl 末尾
        if (dl.lastElementChild !== dd) {
          dl.appendChild(dt);
          dl.appendChild(dd);
        }
        // 标签随弹层语言更新（dl 换语言重渲染时我们的 dt 也可能被保留）
        if (dt.textContent !== texts.label) dt.textContent = texts.label;

        // 计算并更新文本
        let display = texts.unknown;
        let title = '';
        if (prices && parsed.hasAnyBucket) {
          const quoted = quoteParsedUsage(parsed, prices);
          if (quoted.text !== null) {
            display = quoted.text;
            title = quoted.title || '';
          }
        } else if (pricesState.status === 'loading') {
          display = texts.loading;
        }
        if (dd.textContent !== display) dd.textContent = display;
        if (title) {
          if (dd.getAttribute('title') !== title) dd.setAttribute('title', title);
        } else if (dd.hasAttribute('title')) {
          dd.removeAttribute('title');
        }
        dt.setAttribute('data-cost-tips-label', 'cost');
        return finish(true);
      } catch {
        return finish(false);
      }
    }

    /** 扫描整个文档里所有目标 dl 并注入。 */
    function injectAll(rootDocument) {
      if (!rootDocument) return;
      const dlList = rootDocument.querySelectorAll(TURN_DL_SELECTOR + ', ' + SESSION_DL_SELECTOR);
      for (let i = 0; i < dlList.length; i += 1) {
        const dl = dlList[i];
        try {
          applyLineToDl(dl);
        } catch {
          // 单个弹层解析失败不影响其他弹层
        }
      }
    }

    /** 尝试加载价格表；成功后重新注入所有当前弹层。 */
    function ensurePricesThenInject(rootDocument) {
      if (pricesState.status === 'ready') return;
      fetchPrices()
        .then(() => injectAll(rootDocument))
        .catch(() => {
          // 价格表拿不到：保持「未知」，不要反复轰炸日志
        });
    }

    /**
     * 开始监听与注入。
     * MutationObserver 监听 body 的 childList + subtree + characterData：
     *   - 弹层打开 → dl 出现 → 追加；
     *   - 官方数据变化重渲染 → dl 的子节点被替换（我们的节点被移除）→ 再注入；
     *   - 弹层关闭 → dl 消失 → 自然清理。
     * 自己插入时用 <line-mark> 属性做幂等判断，且回调里先 disconnect 再统一 injectAll 后重连，
     * 避免自己写入触发无限循环。
     */
    function startInjector() {
      if (typeof document === 'undefined' || !document.body) return null;
      let mo = null;
      let scheduled = false;
      let stopped = false;
      const rootDocument = document;

      function scanAndReconnect() {
        if (stopped) return;
        // 先把可能已累积的变更记录清掉，再重新扫描；我们的写入不会触发我们自己的逻辑
        if (mo) mo.disconnect();
        // applyLineToDl 内部会 disconnect/observe 我们的 observer：
        // 在扫描期间先暂时摘掉 activeObserver，结束后再挂回去并 resume。
        const savedObserver = activeObserver;
        activeObserver = null;
        try {
          injectAll(rootDocument);
        } catch {
          // 防御
        }
        activeObserver = savedObserver;
        if (mo && !stopped) {
          scheduleObserve();
          mo.takeRecords(); // 清掉扫描期间我们自己写入产生的记录
        }
      }

      function scheduleObserve() {
        if (stopped || !mo) return;
        try {
          mo.observe(rootDocument.body, { childList: true, subtree: true, characterData: true });
        } catch {
          // observe 失败时稍后重试
        }
      }

      function scheduleScan() {
        if (scheduled || stopped) return;
        scheduled = true;
        const run = () => {
          scheduled = false;
          scanAndReconnect();
        };
        if (typeof Promise !== 'undefined' && typeof queueMicrotask === 'function') {
          queueMicrotask(run);
        } else {
          setTimeout(run, 0);
        }
      }

      return function mount() {
        if (typeof MutationObserver !== 'function') {
          // 没有 MutationObserver 的环境（极老浏览器/测试）：退化为一次性注入
          injectAll(rootDocument);
          return () => {};
        }
        mo = new MutationObserver(() => scheduleScan());
        activeObserver = mo;
        scheduleObserve();
        // 首次：先注入现有弹层（若页面已有）
        scanAndReconnect();
        // 价格表：初始加载（失败会重试，最多 3 次；ready 后会自动重新注入）
        ensurePricesThenInject(rootDocument);
        // 周期性兜底重试价格表（仅失败且未超上限时）与兜底扫描
        const timer = setInterval(() => {
          if (stopped) return;
          if (pricesState.status === 'ready') {
            scanAndReconnect();
            return;
          }
          if (pricesState.status === 'failed' && pricesState.attempts < MAX_PRICE_FAILURES) {
            ensurePricesThenInject(rootDocument);
          }
        }, 1500);
        return function unmount() {
          stopped = true;
          if (activeObserver === mo) activeObserver = null;
          if (mo) mo.disconnect();
          if (timer) clearInterval(timer);
          // 移除我们注入的节点（插件卸载时清理）
          try {
            const remaining = rootDocument.querySelectorAll('dt[' + LINE_MARK + '], dd[' + LINE_MARK + ']');
            for (let i = 0; i < remaining.length; i += 1) {
              const node = remaining[i];
              if (node.parentNode) node.parentNode.removeChild(node);
            }
          } catch {
            // 忽略
          }
        };
      };
    }

    // ---------------------------------------------------------------------
    // 5) 插件入口
    // ---------------------------------------------------------------------

    return {
      inject: [],
      apply(ctx) {
        if (injector) return; // 幂等
        const mount = startInjector();
        if (typeof mount === 'function') {
          injector = mount();
          const dispose = () => {
            if (injector) {
              try {
                injector();
              } catch {
                // 忽略
              }
              injector = null;
            }
          };
          if (ctx && typeof ctx.effect === 'function') {
            ctx.effect(() => dispose, 'dsh-cost-tips: usage cost line');
          } else {
            // 没有 ctx.effect 的测试环境：apply 直接启动监听，返回的 dispose 挂在 __logic 上
            void dispose;
          }
        }
      },
      // 暴露纯逻辑与注入函数，便于测试脚本直接调用（不依赖 DOM）
      __logic: {
        PACKAGE_ID,
        PRICES_URL,
        resolvePrice,
        computeCost,
        formatCny,
        createQuote,
        parseTokenCount,
        normalizeLabel,
        splitRoutes,
        parseUsageDl,
        quoteParsedUsage,
        applyLineToDl,
        injectAll,
        fetchPrices,
        pricesState,
        ROW_LABELS,
        TURN_DL_SELECTOR,
        SESSION_DL_SELECTOR,
        LINE_MARK,
        startInjector,
      },
    };
  },
});
