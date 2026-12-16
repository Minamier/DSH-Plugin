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
 *
 * 兜底胶囊（composer dock，见第 5 节）：
 *   官方 UsagePill 在 usage===undefined 或 billedInputTokens+outputTokens===0 时 return null，
 *   此时 dock 里根本没有 [data-composer-stat="usage"]，用户的「花费」行也就无处注入。
 *   因此扫描时检测 div[data-composer-dock] 内是否已有官方 usage 胶囊：
 *     - 没有 → 向 dock 插入一个自绘「用量」胶囊（data-cost-tips-pill 标记），点击打开自绘弹层
 *       （role="dialog"，两列 dl，含 token 明细与「花费」行，复用本文件的 parseUsageDl /
 *       quoteParsedUsage 与价格表）。数据源有两级：
 *         1) 官方胶囊弹层里已有的 dl（DOM 解析，首选）；
 *         2) ctx.sessions（session-controller 的 ISessions）：当官方 UsagePill 因
 *            usage===undefined 或 billedInputTokens+outputTokens===0 而不渲染时，从
 *            sessions.list.getSnapshot() 的主会话（retainedBy.mainView>0）读投影：
 *            0.3.0-rc.2 为快照 state.projectionsBySession[id].values.tokenUsage
 *            （完整投影集）或 state.byId[id].projectionValues.tokenUsage（摘要投影集），
 *            旧环境为 sessions.projectionsBySession[id].values.tokenUsage；
 *            拿不到再用 binding().session.projections.faceOf('tokenUsage') /
 *            节流 refreshProjections(id) 补；子会话（subagentCatalog 中 mode!=='external'，
 *            按 id 去重递归）单独汇总成「子 agent 用量」行。
 *            两者都拿不到时才显示「暂无用量」与「花费 未知」，不强造数字。
 *     - 已出现（或我们自己插入的胶囊自带弹层 dl）→ 移除我们的兜底胶囊与弹层（幂等）。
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

    /** 运行时元素常量：按属性选择器找元素，测试里可用替代实现驱动同一逻辑。 */
    let documentRef = typeof document !== 'undefined' ? document : null;
    let bodyRef = documentRef && documentRef.body ? documentRef.body : null;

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
    // 3b) 会话用量数据源：ctx.sessions（session-controller 的 ISessions）
    //     仅在官方 UsagePill 不渲染 / 官方弹层没有数字时作为数据来源，DOM 解析仍是首选。
    // ---------------------------------------------------------------------

    // 节流次数：不相等即触发 refreshProjections（每个 session 最多一次），防止每轮扫描打 RPC。
    const projectedRefreshLog = new Map();
    // 兜底胶囊按钮上显示的总 token 数（数值未变时避免重复写 DOM/触发 MutationObserver）
    let sessionUsageCache = null;

    /**
     * 从会话列表快照里读一个投影值（DSH 0.3.0-rc.2 契约）：
     *   1) 0.3 list 快照的 projectionsBySession[id].values[key]（完整投影集）
     *   2) 0.3 list 行的 byId[id].projectionValues[key]（摘要投影集）
     *   3) 旧环境 ISessions 上的旁路投影表 sessions.projectionsBySession[id].values[key]
     * 每一层都判 undefined/null；任何一层抛错都继续尝试下一层，全无则返回 undefined。
     * @param {object} sessions
     * @param {object|null} state list.getSnapshot() 结果
     * @param {string} id
     * @param {string} key 投影 key（如 tokenUsage / subagentCatalog）
     */
    function projectionValue(sessions, state, id, key) {
      if (!id || !key) return undefined;
      const fromValues = (values) => {
        if (!values || !isObject(values)) return undefined;
        const value = values[key];
        return value === undefined ? undefined : value;
      };
      const attempts = [
        () => fromValues(state && state.projectionsBySession && state.projectionsBySession[id] && state.projectionsBySession[id].values),
        () => fromValues(state && state.byId && state.byId[id] && state.byId[id].projectionValues),
        () => fromValues(sessions && sessions.projectionsBySession && sessions.projectionsBySession[id] && sessions.projectionsBySession[id].values),
      ];
      for (const attempt of attempts) {
        try {
          const found = attempt();
          if (found !== undefined && found !== null) return found;
        } catch { /* 尝试下一层 */ }
      }
      return undefined;
    }

    /**
     * 读投影里的 tokenUsage：
     *   1) 0.3 快照的 projectionsBySession[id].values.tokenUsage
     *   2) 0.3 快照的 byId[id].projectionValues.tokenUsage
     *   3) 旧环境 sessions.projectionsBySession[id].values.tokenUsage
     * @param {object} sessions
     * @param {string} id
     * @param {object} [state] list.getSnapshot() 结果（可缺省，缺省时内部再取）
     */
    function usageFromProjection(sessions, id, state) {
      if (!sessions || !id) return { usage: null, model: '', provider: '' };
      try {
        const snap = state || (sessions.list && typeof sessions.list.getSnapshot === 'function' ? sessions.list.getSnapshot() : null);
        const byId = (snap && snap.byId) || {};
        const entry = byId[id];
        const pv = projectionValue(sessions, snap, id, 'tokenUsage');
        let model = (entry && entry.model) || '';
        let provider = (entry && entry.provider) || '';
        if (!model) {
          // SessionSummary（byId）不含 model/provider；DSH 把最近一次/下一次模型选择放在
          // modelSelection 投影里：{ lastUsed: { provider, model, ... } | null, next: ... | null }。
          // 成对读取同一项：lastUsed 有 model 就用它，否则用 next；只有 provider 没有 model 视为不可用。
          const selection = projectionValue(sessions, snap, id, 'modelSelection');
          const candidates = [selection && selection.lastUsed, selection && selection.next];
          for (const candidate of candidates) {
            if (!candidate || typeof candidate.model !== 'string' || !candidate.model.trim()) continue;
            model = candidate.model.trim();
            provider = typeof candidate.provider === 'string' ? candidate.provider.trim() : '';
            break;
          }
        }
        return {
          usage: pv || null,
          model,
          provider,
        };
      } catch {
        return { usage: null, model: '', provider: '' };
      }
    }

    /** 节流调用 refreshProjections(id)：同一 session 整个生命周期只请求一次（失败后不再重复轰炸）。 */
    function refreshProjectionsThrottled(sessions, id) {
      if (!sessions || !id || typeof sessions.refreshProjections !== 'function') return;
      if (projectedRefreshLog.has(id)) return;
      projectedRefreshLog.set(id, true);
      try {
        const p = sessions.refreshProjections(id);
        if (p && typeof p.catch === 'function') p.catch(() => {});
      } catch { /* ignore */ }
    }

    /** 尝试 binding(id).session.projections.faceOf('tokenUsage').getSnapshot()。 */
    function usageFromBinding(sessions, id) {
      if (!sessions || !id || typeof sessions.binding !== 'function') return null;
      try {
        const binding = sessions.binding(id);
        const face = binding && binding.session && binding.session.projections
          && typeof binding.session.projections.faceOf === 'function'
          ? binding.session.projections.faceOf('tokenUsage') : null;
        const snapshot = face && typeof face.getSnapshot === 'function' ? face.getSnapshot() : null;
        return snapshot || null;
      } catch {
        return null;
      }
    }

    /** 取主会话（retainedBy.mainView > 0）的 subagentCatalog 投影（0.3 快照 projectionsBySession/byId 均可），没有则退回 byId 中带 parentId === mainId 的项。 */
    function subagentIdsFrom(sessions, mainId) {
      if (!sessions || !mainId) return [];
      try {
        const state = sessions.list.getSnapshot();
        const byId = (state && state.byId) || {};
        const mainEntry = byId[mainId];
        const ids = [];
        const seen = new Set([mainId]);
        const push = (child) => {
          if (!child || !child.id || child.mode === 'external' || seen.has(child.id)) return;
          seen.add(child.id);
          ids.push(child.id);
        };
        const catalog = projectionValue(sessions, state, mainId, 'subagentCatalog');
        if (Array.isArray(catalog)) {
          for (const child of catalog) push(child);
        } else {
          for (const key of Object.keys(byId)) {
            const child = byId[key];
            if (child && child.parentId === mainId) push(child);
          }
        }
        return ids;
      } catch {
        return [];
      }
    }

    /** 全 0（或主会话空）视为没有可展示的用量。 */
    function helperNoUsage(summary) {
      return !summary || !summary.total || summary.total <= 0;
    }

    /**
     * 从 ctx.sessions 读取主会话与子会话的 token 用量。
     * 数据源优先级：retainedBy.mainView>0 的主会话 → 任一有 tokenUsage 的会话 → 空。
     * @returns {{main: object|null, mainModel: string, subagents: Array<object>, subagentCount: number, subagentsEstimated: boolean} | null}
     *   拿不到任何会话（无 ctx.sessions / 无 list 快照）返回 null；拿到了但没用量时 main 为 null。
     */
    function readSessionUsage(sessions) {
      if (!sessions) return null;
      try {
        const list = sessions.list;
        if (!list || typeof list.getSnapshot !== 'function') return null;
        const state = list.getSnapshot();
        if (!state || !isObject(state)) return null;
        const byId = state.byId || {};
        const ids = Array.isArray(state.ids) ? state.ids : Object.keys(byId);
        let entry = null;
        for (const id of ids) {
          const candidate = byId[id];
          if (!candidate) continue;
          if (candidate.retainedBy && (candidate.retainedBy.mainView || 0) > 0) {
            entry = candidate;
            break;
          }
        }
        if (!entry) {
          for (const id of ids) {
            const candidate = byId[id];
            if (!candidate) continue;
            const usage = usageFromProjection(sessions, id, state).usage;
            if (usage !== undefined && usage !== null) {
              entry = candidate;
              break;
            }
          }
        }
        if (!entry) return null;
        const mainId = entry.id || ids[0];
        const mainFound = usageFromProjection(sessions, mainId, state);
        let main = mainFound.usage;
        const mainModel = mainFound.model || '';
        if (!main) {
          const fromBinding = usageFromBinding(sessions, mainId);
          if (fromBinding) main = fromBinding;
        }
        if (!main) refreshProjectionsThrottled(sessions, mainId);

        // 子会话：subagentCatalog（mode!=='external'）里的 child，按 id 去重递归
        const visited = new Set([mainId]);
        const queue = [];
        for (const qid of subagentIdsFrom(sessions, mainId)) {
          visited.add(qid);
          queue.push(qid);
        }
        const subagents = [];
        while (queue.length > 0) {
          const childId = queue.shift();
          const found = usageFromProjection(sessions, childId, state);
          if (!found.usage) {
            const fromBindingChild = usageFromBinding(sessions, childId);
            if (fromBindingChild) found.usage = fromBindingChild;
          }
          if (!found.usage) refreshProjectionsThrottled(sessions, childId);
          if (found.usage) {
            subagents.push({
              id: childId,
              usage: found.usage,
              model: found.model || '',
              provider: found.provider || '',
            });
          }
          // 递归：child 自身也可能带 subagentCatalog
          const childCatalog = projectionValue(sessions, state, childId, 'subagentCatalog');
          if (Array.isArray(childCatalog)) {
            for (const grand of childCatalog) {
              if (grand && grand.id && grand.mode !== 'external' && !visited.has(grand.id)) {
                visited.add(grand.id);
                queue.push(grand.id);
              }
            }
          }
        }
        return { main: main || null, mainModel, subagents, subagentsEstimated: true };
      } catch {
        return null;
      }
    }

    /** 四桶求和（null/非法视为 0）。 */
    function bucketTotal(usage) {
      if (!isObject(usage)) return 0;
      const pick = (value) => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0);
      return pick(usage.uncachedInputTokens) + pick(usage.cacheReadTokens)
        + pick(usage.cacheWriteTokens) + pick(usage.outputTokens);
    }

    /** 把 token 总量格式化成像官方胶囊的「139K tok」。 */
    function formatCompactTokens(total) {
      if (typeof total !== 'number' || !Number.isFinite(total) || total < 0) return '0';
      if (total >= 1_000_000) {
        const value = total / 1_000_000;
        return (value >= 100 ? Math.round(value) : (Math.round(value * 10) / 10)).toString() + 'M';
      }
      if (total >= 1_000) return Math.round(total / 1_000) + 'K';
      return String(Math.round(total));
    }

    /** 会话用量汇总（主会话 + 子会话），供兜底胶囊按钮文本与弹层使用。 */
    function summarizeSessionUsage(snapshot, prices) {
      if (!snapshot || !snapshot.main) return null;
      const subagents = Array.isArray(snapshot.subagents) ? snapshot.subagents : [];
      const subagentTotal = subagents.reduce((acc, item) => acc + bucketTotal(item.usage), 0);
      const total = bucketTotal(snapshot.main) + subagentTotal;
      return {
        mainTotal: bucketTotal(snapshot.main),
        subagentTotal,
        total,
        subagentCount: subagents.length,
        text: formatCompactTokens(total),
      };
    }

    const SUBAGENT_TOTAL_MARK = 'data-cost-tips-subagent-total';
    const SUBAGENT_TOTAL_CLASS = 'dsh-cost-tips-subagent-total';
    const SUBAGENT_TOTAL_STYLE_ID = 'dsh-cost-tips-subagent-total-style';
    const SUBAGENT_TOTAL_ACTIVITIES_SELECTOR = '[data-session-panel-activities="subagents"]';
    const SUBAGENT_TOTAL_CSS = `
.${SUBAGENT_TOTAL_CLASS} { display:flex; align-items:center; justify-content:space-between; gap:12px; box-sizing:border-box; padding:6px 8px 2px; color:var(--dsw-alias-label-tertiary, inherit); font-size:12px; line-height:18px; font-variant-numeric:tabular-nums; }
.${SUBAGENT_TOTAL_CLASS}-label { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.${SUBAGENT_TOTAL_CLASS}-value { flex:none; color:var(--dsw-alias-label-secondary, inherit); text-align:right; }
`.trim();

    /** 把模型引用拆成 provider/model（会话条目的 model 可能是 "provider/model"，也可能是裸 model id）。 */
    function splitModelRef(modelText) {
      const raw = String(modelText === null || modelText === undefined ? '' : modelText).trim();
      if (!raw) return { provider: '', model: '' };
      const slash = raw.indexOf('/');
      if (slash > 0 && slash < raw.length - 1) {
        return { provider: raw.slice(0, slash).trim(), model: raw.slice(slash + 1).trim() };
      }
      return { provider: '', model: raw };
    }

    /**
     * 按子会话自己的 model 解析单价（provider/model、通配、default、占位价回退都由 resolvePrice 处理）。
     * provider 未知时（裸 model id 或空模型）交给 resolvePrice 走 default 回退。
     */
    function resolveSubagentPrice(prices, item) {
      if (!prices) return null;
      const rawModel = String((item && item.model) || '').trim();
      const rawProvider = String((item && item.provider) || '').trim();
      const ref = splitModelRef(rawModel);
      if (rawProvider) {
        const model = ref.provider && ref.provider === rawProvider ? ref.model : rawModel;
        return resolvePrice(prices, rawProvider, model);
      }
      if (ref.provider && ref.model) return resolvePrice(prices, ref.provider, ref.model);
      if (ref.model) return resolvePrice(prices, '', ref.model);
      return resolvePrice(prices, '', '');
    }

    /**
     * 子 agent 用量汇总（官方 dl 弹层、兜底弹层、会话面板合计行共用）：
     * 每个子会话按自己的 model/price 计费，并收集估算口径说明（default/通配/占位价/未知模型/缺少单价）。
     * @returns {{count:number, tokenTotal:number, amount:number|null, partialAmount:number, unknownCount:number, hasUnknown:boolean, notes:string[], priced:boolean}}
     */
    function summarizeSubagentUsage(snapshot, prices, lang) {
      const en = String(lang || '').toLowerCase().startsWith('en');
      const subagents = snapshot && Array.isArray(snapshot.subagents) ? snapshot.subagents : [];
      const count = subagents.length;
      const tokenTotal = subagents.reduce((acc, item) => acc + bucketTotal(item && item.usage), 0);
      if (count === 0) {
        return {
          count: 0, tokenTotal: 0, amount: null, partialAmount: 0,
          unknownCount: 0, hasUnknown: false, notes: [], priced: Boolean(prices),
        };
      }
      let amount = 0;
      let unknownCount = 0;
      const notes = [];
      const seenNotes = new Set();
      const addNote = (text) => {
        if (text && !seenNotes.has(text)) {
          seenNotes.add(text);
          notes.push(text);
        }
      };
      for (const item of subagents) {
        const id = item && item.id ? String(item.id) : '?';
        const rawModel = item && item.model ? String(item.model).trim() : '';
        const modelLabel = rawModel || (en ? 'unknown model' : '未知模型');
        if (!prices) {
          unknownCount += 1;
          continue;
        }
        const price = resolveSubagentPrice(prices, item);
        const cost = computeCost(item && item.usage, price);
        if (!price || cost === null) {
          unknownCount += 1;
          addNote(en
            ? 'Sub-session ' + id + ' (model ' + modelLabel + ') has no available price; cost unknown'
            : '子会话 ' + id + '（模型 ' + modelLabel + '）缺少可用单价，费用未知');
          continue;
        }
        amount += cost;
        if (!rawModel) {
          if (price.matchedKey === 'default') {
            addNote(en
              ? 'Sub-session model unknown (' + id + '), estimated with default fallback price'
              : '子会话模型未知（' + id + '），按 default 回退价估算');
          } else {
            addNote(en
              ? 'Sub-session model unknown (' + id + '), cost estimated with ' + price.matchedKey
              : '子会话模型未知（' + id + '），费用按 ' + price.matchedKey + ' 估算');
          }
        } else if (price.matchedKey === 'default') {
          addNote(en
            ? 'Sub-session model ' + rawModel + ' has no dedicated price; estimated with default fallback price'
            : '子会话模型 ' + rawModel + ' 未单独配置单价，按 default 回退价估算');
        } else if (price.matchedKey && price.matchedKey.indexOf('*') >= 0) {
          addNote(en
            ? 'Sub-session model ' + rawModel + ' estimated with wildcard price ' + price.matchedKey
            : '子会话模型 ' + rawModel + ' 按通配价 ' + price.matchedKey + ' 估算');
        }
        if (price.placeholder === true) {
          addNote(en
            ? 'Price table uses placeholder prices; verify against your actual bill'
            : '价格表为占位价，请按实际账单核对');
        }
      }
      const priced = Boolean(prices);
      return {
        count,
        tokenTotal,
        amount: priced && unknownCount === 0 ? amount : null,
        partialAmount: amount,
        unknownCount,
        hasUnknown: !priced || unknownCount > 0,
        notes,
        priced,
      };
    }

    /**
     * 合并主会话报价与子 agent 汇总，生成「花费」行文本与 title。
     * 无子会话时完全沿用主会话报价；有子会话时显示「总费用（含子 agent ¥x）」，title 拆分主/子费用与估算口径。
     */
    function composeCostQuote(quoted, summary, prices, strings) {
      const en = Boolean(strings && strings.lang && String(strings.lang).toLowerCase().startsWith('en'));
      const mainText = quoted && quoted.text !== null && quoted.text !== undefined ? quoted.text : null;
      const mainTitle = (quoted && quoted.title) || '';
      if (!summary || summary.count <= 0) {
        return {
          text: mainText !== null ? mainText : (prices ? strings.unknown : (pricesState.status === 'loading' ? strings.loading : strings.unknown)),
          title: mainText !== null ? mainTitle : '',
        };
      }
      const status = prices ? 'ready' : (pricesState.status === 'loading' ? 'loading' : 'unknown');
      if (status === 'loading') return { text: strings.loading, title: '' };
      if (status !== 'ready') {
        let title = mainTitle;
        title = (title ? title + (en ? '; ' : '；') : '') + (en
          ? 'Subagent total: ' + summary.count + ' sub-session' + (summary.count === 1 ? '' : 's')
            + ', ' + summary.tokenTotal.toLocaleString('en-US') + ' tok; cost unknown'
          : '子 agent 合计：' + summary.count + ' 个子会话，'
            + summary.tokenTotal.toLocaleString('en-US') + ' tok；费用未知');
        return { text: strings.unknown, title };
      }
      const mainKnown = mainText !== null && quoted && typeof quoted.amount === 'number' && Number.isFinite(quoted.amount);
      const subKnown = !summary.hasUnknown && summary.amount !== null && typeof summary.amount === 'number' && Number.isFinite(summary.amount);
      let text = strings.unknown;
      if (mainKnown && subKnown) {
        text = formatCny(quoted.amount + summary.amount) + (en
          ? ' (incl. subagents ' + formatCny(summary.amount) + ')'
          : '（含子 agent ' + formatCny(summary.amount) + '）');
      } else if (mainKnown) {
        text = mainText + (en
          ? ' (incl. subagents ' + strings.unknown + ')'
          : '（含子 agent ' + strings.unknown + '）');
      }
      const parts = [];
      if (mainTitle) parts.push(mainTitle);
      const mainPart = mainKnown ? mainText : strings.unknown;
      const subPart = subKnown ? formatCny(summary.amount) : strings.unknown;
      parts.push(en
        ? 'Main ' + mainPart + '; subagent total ' + subPart
          + ' (' + summary.count + ' sub-session' + (summary.count === 1 ? '' : 's')
          + ', ' + summary.tokenTotal.toLocaleString('en-US') + ' tok)'
        : '主会话 ' + mainPart + '；子 agent 合计 ' + subPart
          + '（' + summary.count + ' 个子会话，' + summary.tokenTotal.toLocaleString('en-US') + ' tok）');
      if (summary.unknownCount > 0) {
        parts.push(en
          ? summary.unknownCount + ' sub-session' + (summary.unknownCount === 1 ? '' : 's')
            + ' have no available price; subagent total cost unknown'
          : '有 ' + summary.unknownCount + ' 个子会话缺少可用单价，子 agent 合计费用未知');
      }
      for (const note of summary.notes) parts.push(note);
      return { text, title: parts.join('；') };
    }

    /** 会话面板 subagents 分栏底部合计行的文案与 title（无子会话时返回 null）。 */
    function subagentTotalContent(summary, prices, lang) {
      if (!summary || summary.count <= 0) return null;
      const en = String(lang || '').toLowerCase().startsWith('en');
      const sessionsText = en
        ? summary.count + ' sub-session' + (summary.count === 1 ? '' : 's')
        : summary.count + ' 个子会话';
      const tokensText = summary.tokenTotal.toLocaleString('en-US') + ' tok';
      let value;
      let title;
      if (!prices) {
        value = pricesState.status === 'loading' ? (en ? 'Calculating…' : '计算中…') : (en ? 'Unknown' : '未知');
        title = en
          ? 'Subagent total: ' + sessionsText + ', ' + tokensText + '; cost ' + value
          : '子 agent 合计：' + sessionsText + '，共 ' + tokensText + '；费用' + value;
      } else if (summary.hasUnknown) {
        value = en ? 'Unknown' : '未知';
        title = en
          ? 'Subagent total: ' + sessionsText + ', ' + tokensText + '; cost unknown ('
            + summary.unknownCount + ' sub-session' + (summary.unknownCount === 1 ? '' : 's')
            + ' missing a price)'
          : '子 agent 合计：' + sessionsText + '，共 ' + tokensText + '；费用未知（'
            + summary.unknownCount + ' 个子会话缺少可用单价）';
      } else {
        value = formatCny(summary.amount);
        title = en
          ? 'Subagent total: ' + sessionsText + ', ' + tokensText + '; cost ' + value
          : '子 agent 合计：' + sessionsText + '，共 ' + tokensText + '；费用 ' + value;
      }
      if (summary.notes.length > 0) title += (en ? '; ' : '；') + summary.notes.join(en ? '; ' : '；');
      return { label: en ? 'Subagent total' : '子 agent 合计', value, title };
    }

    function listChildrenOf(node) {
      const out = [];
      if (!node || !node.children) return out;
      for (let i = 0; i < node.children.length; i += 1) out.push(node.children[i]);
      return out;
    }

    /** 确保会话面板合计行的独立样式已挂到文档（卸载时移除）。 */
    function ensureSubagentTotalStyles(doc) {
      if (!doc || typeof doc.createElement !== 'function') return;
      if (typeof doc.getElementById === 'function') {
        try {
          if (doc.getElementById(SUBAGENT_TOTAL_STYLE_ID)) return;
        } catch { /* ignore */ }
      }
      const host = doc.head || doc.body;
      if (!host || typeof host.appendChild !== 'function') return;
      const style = doc.createElement('style');
      style.id = SUBAGENT_TOTAL_STYLE_ID;
      style.textContent = SUBAGENT_TOTAL_CSS;
      host.appendChild(style);
    }

    /**
     * 在会话面板 subagents 分栏的活动列表之后补一行「子 agent 合计」。
     * 行与活动列表同父（同一面板 body 内），随分栏折叠一起隐藏；无子会话时移除；重复扫描幂等。
     */
    function applySubagentTotal(rootDocument) {
      if (!rootDocument || typeof rootDocument.querySelectorAll !== 'function') return;
      let snapshot = null;
      try {
        snapshot = readSessionUsage(sessionsRef);
      } catch {
        snapshot = null;
      }
      const prices = pricesState.status === 'ready' ? pricesState.prices : null;
      const lang = currentLang();
      const summary = summarizeSubagentUsage(snapshot, prices, lang);
      const content = subagentTotalContent(summary, prices, lang);
      const keptRows = new Set();
      let activitiesList = [];
      try {
        activitiesList = rootDocument.querySelectorAll(SUBAGENT_TOTAL_ACTIVITIES_SELECTOR);
      } catch {
        activitiesList = [];
      }
      for (let i = 0; activitiesList && i < activitiesList.length; i += 1) {
        const activities = activitiesList[i];
        if (!activities || !activities.parentNode) continue;
        // 只处理 subagents 分栏；若祖先带 data-session-panel-section，必须是 subagents。
        let section = activities.parentNode;
        let allowed = true;
        while (section) {
          if (section.getAttribute && typeof section.getAttribute === 'function'
            && section.hasAttribute && section.hasAttribute('data-session-panel-section')) {
            if (section.getAttribute('data-session-panel-section') !== 'subagents') allowed = false;
            break;
          }
          section = section.parentNode || null;
        }
        if (!allowed) continue;
        const parent = activities.parentNode;
        const kids = listChildrenOf(parent);
        let row = null;
        for (const child of kids) {
          if (!child || typeof child.getAttribute !== 'function') continue;
          if (child.getAttribute(SUBAGENT_TOTAL_MARK) !== '1') continue;
          if (!row) row = child;
          else if (typeof parent.removeChild === 'function') parent.removeChild(child);
        }
        if (!content) {
          if (row && typeof parent.removeChild === 'function') parent.removeChild(row);
          continue;
        }
        const doc = activities.ownerDocument || rootDocument;
        if (!doc || typeof doc.createElement !== 'function') continue;
        if (!row) {
          row = doc.createElement('div');
          row.setAttribute(SUBAGENT_TOTAL_MARK, '1');
          row.setAttribute('class', SUBAGENT_TOTAL_CLASS);
          row.setAttribute('aria-label', content.label);
          const label = doc.createElement('span');
          label.setAttribute('class', SUBAGENT_TOTAL_CLASS + '-label');
          label.textContent = content.label;
          const value = doc.createElement('span');
          value.setAttribute('class', SUBAGENT_TOTAL_CLASS + '-value');
          value.textContent = content.value;
          row.appendChild(label);
          row.appendChild(value);
        } else {
          const spans = listChildrenOf(row);
          let label = spans[0];
          let value = spans[1];
          if (!label || !value || label.tagName !== 'SPAN' || value.tagName !== 'SPAN') {
            while (row.firstChild && typeof row.removeChild === 'function') row.removeChild(row.firstChild);
            label = doc.createElement('span');
            label.setAttribute('class', SUBAGENT_TOTAL_CLASS + '-label');
            value = doc.createElement('span');
            value.setAttribute('class', SUBAGENT_TOTAL_CLASS + '-value');
            row.appendChild(label);
            row.appendChild(value);
          }
          if (label.textContent !== content.label) label.textContent = content.label;
          if (value.textContent !== content.value) value.textContent = content.value;
        }
        if (row.getAttribute('title') !== content.title) row.setAttribute('title', content.title);
        ensureSubagentTotalStyles(doc);
        // 保证紧跟在活动列表之后（同父，位于面板 body 内）。
        const currentKids = listChildrenOf(parent);
        let actIdx = -1;
        for (let k = 0; k < currentKids.length; k += 1) {
          if (currentKids[k] === activities) { actIdx = k; break; }
        }
        const next = actIdx >= 0 ? (currentKids[actIdx + 1] || null) : null;
        if (next !== row && typeof parent.insertBefore === 'function') parent.insertBefore(row, next);
        keptRows.add(row);
      }
      // 清理孤立的旧合计行（活动列表消失或位于其他分栏时不再保留）。
      try {
        const existing = rootDocument.querySelectorAll('[' + SUBAGENT_TOTAL_MARK + '="1"]');
        for (let i = 0; existing && i < existing.length; i += 1) {
          const node = existing[i];
          if (!keptRows.has(node) && node && node.parentNode && typeof node.parentNode.removeChild === 'function') {
            node.parentNode.removeChild(node);
          }
        }
      } catch { /* ignore */ }
    }

    /** 移除会话面板合计行与独立样式（插件卸载时调用）。 */
    function removeSubagentTotal(rootDocument) {
      if (!rootDocument) return;
      try {
        if (typeof rootDocument.querySelectorAll === 'function') {
          const rows = rootDocument.querySelectorAll('[' + SUBAGENT_TOTAL_MARK + '="1"]');
          for (let i = 0; rows && i < rows.length; i += 1) {
            const node = rows[i];
            if (node && node.parentNode && typeof node.parentNode.removeChild === 'function') node.parentNode.removeChild(node);
          }
        }
        const style = typeof rootDocument.getElementById === 'function' ? rootDocument.getElementById(SUBAGENT_TOTAL_STYLE_ID) : null;
        if (style && style.parentNode && typeof style.parentNode.removeChild === 'function') style.parentNode.removeChild(style);
      } catch { /* ignore */ }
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
    // 当前生效的兜底胶囊状态（apply 时创建，effect dispose 时清理）；未 mount 时为 null
    let fallbackState = null;
    // 当前 apply 拿到的 ctx.sessions（session-controller 服务；可能不存在）；dispose 时清空
    let sessionsRef = null;

    /** 取当前生效的 UI 文案（按页面/弹层语言自适应，默认中文）。 */
    function uiText(dl) {
      // 优先看弹层自己的语言：官方弹层里 dt/dd 的文本就是本地化后的。
      const parsed = dl ? parseUsageDl(dl) : null;
      const lang = (parsed && parsed.lang) || currentLang();
      const strings = (lang && lang.startsWith('en')) ? {
        label: 'Cost', unknown: 'Unknown', loading: 'Calculating…',
        subagent: 'Subagent usage', lang: lang || 'zh',
      } : { label: '花费', unknown: '未知', loading: '计算中…', subagent: '子 agent 用量', lang: lang || 'zh' };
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

    /** 兜底胶囊的 CSS 变量回退文案（按页面语言）。 */
    function fallbackStrings() {
      const lang = currentLang();
      if (lang && (lang.startsWith('en') || lang.startsWith('ja') || lang.startsWith('es')
        || lang.startsWith('fr') || lang.startsWith('de') || lang.startsWith('ru') || lang.startsWith('pt'))) {
        return {
          label: 'Usage', title: 'Session usage', empty: 'No token usage data yet',
          cost: 'Cost', unknown: 'Unknown', loading: 'Calculating…',
          lang: 'en',
          mainUsage: 'Session usage (main)',
          subagentUsage: (count) => 'Subagent usage (' + count + ' sub-session' + (count === 1 ? '' : 's') + ')',
          subagentEstimate: 'Estimated at default price (subagent model unknown)',
          model: 'Provider / model', input: 'Uncached input', cacheRead: 'Cached input',
          cacheWrite: 'Cache write', output: 'Output',
        };
      }
      return {
        label: '用量', title: '会话用量', empty: '暂无 token 用量数据',
        cost: '花费', unknown: '未知', loading: '计算中…',
        lang: 'zh',
        mainUsage: '会话用量（主会话）',
        subagentUsage: (count) => '子 agent 用量（' + count + ' 个子会话）',
        subagentEstimate: '按默认单价估算（子会话模型未知）',
        model: '提供方 / 模型', input: '未缓存输入', cacheRead: '缓存读取',
        cacheWrite: '缓存写入', output: '输出',
      };
    }

    /** 在 dl 的直接子节点里找带我们标记的 dt/dd（不用 :scope，兼容性更好）。
     *  value 可选：只匹配 data-cost-tips-line 等于该值的行（避免把 subagent 行当成花费行）。 */
    function findDirectChild(dl, tagName, selector, value) {
      const children = dl.children;
      if (!children) return null;
      const matchValue = (node) => value === undefined || (node.getAttribute && node.getAttribute(LINE_MARK) === value);
      for (let i = 0; i < children.length; i += 1) {
        const node = children[i];
        if (node && node.tagName === tagName && node.hasAttribute && node.hasAttribute(LINE_MARK)) {
          if (matchValue(node)) return node;
        }
      }
      // 兼容老环境：有 querySelector 但没有 :scope —— 退化为 querySelectorAll 过滤直接子节点
      if (typeof dl.querySelectorAll === 'function') {
        try {
          const candidates = dl.querySelectorAll(selector);
          for (let i = 0; i < candidates.length; i += 1) {
            if (candidates[i].parentNode === dl && matchValue(candidates[i])) return candidates[i];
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
        let dt = findDirectChild(dl, 'DT', DT_SELECTOR, '1');
        let dd = findDirectChild(dl, 'DD', DD_SELECTOR, '1');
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

        // 弹层若就是我们的兜底弹层（中间夹着子 agent 行等自定义行），整体交给 renderFallbackDl 重写，
        // 避免只跑单行逻辑把它们清掉或把子 agent 行误当「花费」行。
        if (dl.getAttribute && dl.getAttribute('data-cost-tips-panel-dl') === '1') {
          renderPanelDl(dl, fallbackStrings());
          return finish(true);
        }

        // 计算并更新文本
        let display = texts.unknown;
        let title = '';
        let turnEmpty = false;
        if (prices && parsed.hasAnyBucket) {
          const quoted = quoteParsedUsage(parsed, prices);
          let snapshot = null;
          try {
            snapshot = readSessionUsage(sessionsRef);
          } catch {
            snapshot = null;
          }
          const subSummary = summarizeSubagentUsage(snapshot, prices, texts.lang);
          const composed = composeCostQuote(quoted, subSummary, prices, texts);
          display = composed.text;
          title = composed.title || '';
        } else if (pricesState.status === 'loading') {
          display = texts.loading;
        } else {
          // 没有任何可解析的 token 桶（「本轮没有用量」的弹层）：标记出来，
          // 避免「本轮用量」弹层把会话级子 agent 合计错当本轮数据展示。
          turnEmpty = true;
        }
        if (dd.textContent !== display) dd.textContent = display;
        if (title) {
          if (dd.getAttribute('title') !== title) dd.setAttribute('title', title);
        } else if (dd.hasAttribute('title')) {
          dd.removeAttribute('title');
        }
        if (turnEmpty) {
          if (dl.getAttribute('data-cost-tips-turn-empty') !== '1') dl.setAttribute('data-cost-tips-turn-empty', '1');
        } else if (dl.hasAttribute('data-cost-tips-turn-empty')) {
          dl.removeAttribute('data-cost-tips-turn-empty');
        }
        dt.setAttribute('data-cost-tips-label', 'cost');        return finish(true);
      } catch {
        return finish(false);
      }
    }

    /**
     * 官方胶囊弹层（session-stats dl）与「本轮用量」弹层（turn dl）里各补一行「子 agent 用量」
     * （若有子会话用量）。已存在的子 agent 行按 data-cost-tips-line="subagent" 识别并更新；
     * 没有子会话时不占位。
     * @param {Element} dl
     * @param {{subagent?: string}} texts
     * @param {boolean} [turnOnly] 只处理「本轮用量」弹层里的行：可见性另行守住，
     *   不随主会话卸载从 session-stats 行里删（两个弹层各自独立判断）。
     */
    function applySubagentLineToDl(dl, texts, turnOnly) {
      if (!dl || !dl.children) return;
      // 判断节点是否在「本轮用量」弹层里：真实 DOM 用 closest；测试 stub 没有 closest，
      // 退化为沿 parentNode 上溯找带 data-turn-usage-details 的祖先（与真实 DOM 同语义）。
      const isTurnOrAncestor = (node) => {
        let cursor = node;
        let guard = 0;
        while (cursor && guard < 64) {
          guard += 1;
          if (cursor.hasAttribute && cursor.hasAttribute && typeof cursor.getAttribute === 'function') {
            if (cursor.getAttribute('data-turn-usage-details') !== null) return true;
          }
          if (typeof cursor.closest === 'function') {
            try {
              if (cursor.closest(TURN_DL_SELECTOR)) return true;
            } catch { /* ignore */ }
          }
          cursor = cursor.parentNode || null;
        }
        return false;
      };
      const snapshot = readSessionUsage(sessionsRef);
      // 按「本轮用量」弹层归属分流：turn 里的子 agent 行只由 turn dl 增删，
      // session-stats 里的行只由该弹层增删（调外层时各自独立）。
      const ownedSubagentLine = (node) => {
        if (!node || typeof node.getAttribute !== 'function' || node.getAttribute(LINE_MARK) !== 'subagent') return false;
        return isTurnOrAncestor(node) === Boolean(turnOnly);
      };
      let dt = null;
      let dd = null;
      for (let i = 0; i < dl.children.length; i += 1) {
        const node = dl.children[i];
        if (!ownedSubagentLine(node)) continue;
        if (node.tagName === 'DT') dt = node; else if (node.tagName === 'DD') dd = node;
      }
      // 本轮用量行：沿用官方 turn dl 的语言（中/英），回退页面语言。
      const parsed = turnOnly ? parseUsageDl(dl) : null;
      const turnLang = (parsed && parsed.lang) || currentLang();
      const labelOf = () => {
        if (turnOnly) {
          return (turnLang && turnLang.startsWith('en')) ? 'Subagent usage' : '子 agent 用量';
        }
        return (texts && texts.subagent) || '子 agent 用量';
      };
      const subagents = snapshot && Array.isArray(snapshot.subagents) ? snapshot.subagents : [];
      if (subagents.length === 0) {
        if (dt && dt.parentNode) dt.parentNode.removeChild(dt);
        if (dd && dd.parentNode) dd.parentNode.removeChild(dd);
        return;
      }
      if (turnOnly && dl.getAttribute && dl.getAttribute('data-cost-tips-turn-empty') === '1') {
        // 「本轮没有用量」的弹层不显示子 agent 合计行（无本轮数据时不误导；等官方数据出现再补）。
        if (dt && dt.parentNode) dt.parentNode.removeChild(dt);
        if (dd && dd.parentNode) dd.parentNode.removeChild(dd);
        return;
      }
      const doc = dl.ownerDocument || (typeof document !== 'undefined' ? document : null);
      if (!doc) return;
      // 先找好插入位置（「花费」行之前；没有花费行则放末尾），再创建并插入，避免 append 两次
      const costDt = findDirectChild(dl, 'DT', DT_SELECTOR, '1');
      // 幂等：已有子 agent 行时只更新文本并保证顺序在「花费」行之前，
      // 不新建、不挪动——避免旧行残留或重复插入导致 dt 数量 > 1。
      // 说明：DOM 上按 LINE_MARK 直接比对而不是用 getAttribute（测试 stub 的 hasAttribute/getAttribute
      // 语义与真实 DOM 不一致时也能工作）。
      if (dt && dd) {
        // nextSibling 在真实 DOM 与 stub 里不一定有；没有时退化为按 children 顺序判断。
        const nextOf = (node) => {
          if (typeof node.nextSibling !== 'undefined') return node.nextSibling;
          const idx = dl.children ? dl.children.indexOf(node) : -1;
          return idx >= 0 ? (dl.children[idx + 1] || null) : null;
        };
        if (costDt && dt.parentNode === dl && dd.parentNode === dl) {
          try {
            if (nextOf(dt) !== dd) dl.insertBefore(dt, dd);
            if (nextOf(dd) !== costDt) dl.insertBefore(dd, costDt);
          } catch { /* ignore */ }
        }
        const label0 = labelOf();
        const subTotal0 = subagents.reduce((acc, item) => acc + bucketTotal(item.usage), 0);
        const text0 = formatSubagentLineValue(subagents.length, subTotal0, turnLang);
        if (dt.textContent !== label0) dt.textContent = label0;
        if (dd.textContent !== text0) dd.textContent = text0;
        return;
      }
      const ref = costDt && costDt.parentNode === dl ? costDt : null;
      const createdDt = !dt;
      const createdDd = !dd;
      if (createdDt) {
        dt = doc.createElement('dt');
        dt.setAttribute(LINE_MARK, 'subagent');
      }
      if (createdDd) {
        dd = doc.createElement('dd');
        dd.setAttribute(LINE_MARK, 'subagent');
      }
      try {
        if (createdDt) dl.insertBefore(dt, ref);
        if (createdDd) dl.insertBefore(dd, ref);
      } catch {
        if (createdDt && dt.parentNode !== dl) dl.appendChild(dt);
        if (createdDd && dd.parentNode !== dl) dl.appendChild(dd);
      }
      const label = labelOf();
      const subTotal = subagents.reduce((acc, item) => acc + bucketTotal(item.usage), 0);
      const text = formatSubagentLineValue(subagents.length, subTotal, turnLang);
      if (dt.textContent !== label) dt.textContent = label;
      if (dd.textContent !== text) dd.textContent = text;
    }

    /**
     * 「子 agent 用量」行的 dd 文本：dt 已经是 label，dd 只显示数量文本，避免视觉重复。
     * 中文：600 tok（2 个子会话）；英文：600 tok（2 subagent sessions）。
     */
    function formatSubagentLineValue(count, tokenTotal, lang) {
      const en = String(lang || '').toLowerCase().startsWith('en');
      const totalText = tokenTotal.toLocaleString('en-US') + ' tok';
      if (en) {
        return totalText + '（' + count + ' subagent session' + (count === 1 ? '' : 's') + '）';
      }
      return totalText + '（' + count + ' 个子会话）';
    }
    /** 扫描整个文档里所有目标 dl 并注入。 */
    function injectAll(rootDocument) {
      if (!rootDocument) return;
      const dlList = rootDocument.querySelectorAll(TURN_DL_SELECTOR + ', ' + SESSION_DL_SELECTOR);
      for (let i = 0; i < dlList.length; i += 1) {
        const dl = dlList[i];
        try {
          applyLineToDl(dl);
          // 官方弹层（session-stats 与「本轮用量」）有子会话时补一行「子 agent 用量」（无子会话时移除）
          if (dl && dl.hasAttribute) {
            if (dl.hasAttribute('data-session-stats-usage')) {
              applySubagentLineToDl(dl, uiText(dl));
            } else if (dl.hasAttribute('data-turn-usage-details')) {
              applySubagentLineToDl(dl, uiText(dl), true);
            }
          }
        } catch {
          // 单个弹层解析失败不影响其他弹层
        }
      }
      // 会话面板 subagents 分栏底部合计行（与弹层扫描同一次注入，幂等）
      try {
        applySubagentTotal(rootDocument);
      } catch { /* ignore */ }
    }

    /** 尝试加载价格表；成功后重新注入所有当前弹层。 */
    function ensurePricesThenInject(rootDocument) {
      if (pricesState.status === 'ready') return;
      fetchPrices()
        .then(() => {
          injectAll(rootDocument);
          ensureFallback();
          if (fallbackState) fallbackState.refresh();
        })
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
          ensureFallback();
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
            removeSubagentTotal(rootDocument);
          } catch {
            // 忽略
          }
          // 兜底胶囊与弹层一并清理
          if (fallbackState) {
            try {
              fallbackState.destroy();
            } catch { /* ignore */ }
          }
        };
      };
    }

    /** 兜底胶囊：扫描 dock 并在官方 usage 胶囊缺席时注入自绘胶囊。 */
    function ensureFallback() {
      if (!fallbackState) return;
      try {
        fallbackState.ensure();
      } catch {
        // 单个 dock 异常不影响其它注入
      }
    }

    // ---------------------------------------------------------------------
    // 5) 兜底胶囊：官方 UsagePill 不渲染时向 composer dock 注入自绘胶囊
    // ---------------------------------------------------------------------

    const DOCK_SELECTOR = '[data-composer-dock]';
    const USAGE_PILL_SELECTOR = '[data-composer-stat="usage"]';
    const PILL_MARK = 'data-cost-tips-pill';
    const PANEL_MARK = 'data-cost-tips-panel';
    const FALLBACK_ID = 'dsh-cost-tips-fallback';

    const FALLBACK_CSS = `
[${PILL_MARK}] { display:inline-flex; min-width:0; font-size:calc(var(--dsh-content-font-size-secondary,13px) - 1px); line-height:calc(20px + var(--dsh-content-font-delta-secondary,0px)); }
[${PILL_MARK}] > button { display:inline-flex; align-items:center; gap:6px; box-sizing:border-box; max-width:100%; padding:1px 8px; border:none; border-radius:var(--dsw-radius-sm); background:transparent; color:var(--dsw-alias-label-tertiary); font:inherit; font-variant-numeric:tabular-nums; line-height:inherit; white-space:nowrap; cursor:pointer; }
[${PILL_MARK}] > button[aria-expanded='true'] { background:var(--dsw-alias-interactive-bg-hover); color:var(--dsw-alias-label-secondary); }
@media (hover: hover) { [${PILL_MARK}] > button:hover { background:var(--dsw-alias-interactive-bg-hover); color:var(--dsw-alias-label-secondary); } }
[${PILL_MARK}] > button:focus-visible { outline:2px solid var(--dsw-alias-label-tertiary); outline-offset:1px; }
[${PANEL_MARK}] { position:fixed; z-index:1100; box-sizing:border-box; width:max-content; min-width:min(300px, calc(100vw - 24px)); max-width:min(440px, calc(100vw - 24px)); padding:16px; border:0; border-radius:var(--dsw-radius-lg); background:var(--dsw-specific-menu); backdrop-filter:var(--dsw-menu-backdrop-filter); box-shadow:var(--dsw-elevation-prominent); font-size:12px; line-height:18px; color:var(--dsw-alias-label-secondary); cursor:default; max-height:calc(100dvh - 24px); overflow-x:hidden; overflow-y:auto; }
[${PANEL_MARK}] .dct-title { display:flex; justify-content:space-between; gap:16px; margin-bottom:8px; color:var(--dsw-alias-label-primary); font-weight:500; }
[${PANEL_MARK}] .dct-title-value { font-variant-numeric:tabular-nums; }
[${PANEL_MARK}] .dct-rule { margin-bottom:10px; border-top:0.5px solid var(--dsw-alias-border-l2); }
[${PANEL_MARK}] .dct-details { display:grid; grid-template-columns:minmax(76px,auto) minmax(0,1fr); gap:6px 16px; margin:0; color:var(--dsw-alias-label-tertiary); }
[${PANEL_MARK}] .dct-details dt, [${PANEL_MARK}] .dct-details dd { min-width:0; margin:0; }
[${PANEL_MARK}] .dct-details dd { color:var(--dsw-alias-label-secondary); font-variant-numeric:tabular-nums; text-align:right; }
[${PANEL_MARK}] .dct-empty { color:var(--dsw-alias-label-tertiary); }
`.trim();

    function rectOf(node) {
      try {
        return typeof node.getBoundingClientRect === 'function' ? node.getBoundingClientRect() : null;
      } catch {
        return null;
      }
    }

    function containsNode(parent, child) {
      if (!parent || !child) return false;
      if (typeof parent.contains === 'function') {
        try {
          if (parent.contains(child)) return true;
        } catch { /* ignore */ }
      }
      let cursor = child.parentNode;
      while (cursor) {
        if (cursor === parent) return true;
        cursor = cursor.parentNode;
      }
      return false;
    }

    /** 把自绘弹层定位在胶囊上方（保持屏幕内）。 */
    function positionPanel(panel, anchor) {
      const a = rectOf(anchor);
      const p = rectOf(panel);
      if (!a) return;
      const vw = (typeof window !== 'undefined' && window.innerWidth) || 1280;
      const vh = (typeof window !== 'undefined' && window.innerHeight) || 800;
      const pw = (p && p.width) || 320;
      const ph = (p && p.height) || 160;
      const left = Math.max(12, Math.min(a.left, vw - pw - 12));
      const top = Math.max(12, a.top - 8 - ph);
      panel.style.left = left + 'px';
      panel.style.top = top + 'px';
    }

    /** 把解析结果写成弹层 dl 的子节点（替换旧行）。 */
    function renderFallbackDl(dl, parsed, prices, strings) {
      while (dl.firstChild) dl.removeChild(dl.firstChild);
      const doc = dl.ownerDocument || (typeof document !== 'undefined' ? document : null);
      if (!doc) return;
      const addRow = (label, value, title) => {
        const dt = doc.createElement('dt');
        dt.textContent = label;
        const dd = doc.createElement('dd');
        dd.textContent = value;
        if (title) dd.setAttribute('title', title);
        dl.appendChild(dt);
        dl.appendChild(dd);
      };
      if (!parsed.hasAnyBucket) {
        addRow(strings.label, strings.empty);
        addRow(strings.cost, strings.unknown);
        return;
      }
      const first = parsed.routes.length > 0 ? parsed.routes[0] : null;
      const exact = (value) => (value === null || value === undefined ? '0' : Number(value).toLocaleString('en-US')) + ' tok';
      addRow(first ? strings.model : strings.input, first ? first.provider + '/' + first.model : exact(parsed.usage.uncachedInputTokens));
      if (first) addRow(strings.input, exact(parsed.usage.uncachedInputTokens));
      addRow(strings.cacheRead, exact(parsed.usage.cacheReadTokens));
      addRow(strings.cacheWrite, exact(parsed.usage.cacheWriteTokens));
      addRow(strings.output, exact(parsed.usage.outputTokens));
      const quoted = prices ? quoteParsedUsage(parsed, prices) : null;
      addRow(strings.cost, quoted && quoted.text !== null ? quoted.text : (prices ? strings.unknown : (pricesState.status === 'loading' ? strings.loading : strings.unknown)), quoted ? quoted.title : '');
    }

    /** 让一个 dl（官方弹层或我们的兜底弹层）的解析结果与价格表一致。 */
    function renderPanelDl(dl, strings) {
      let parsed = parseUsageDl(dl);
      // 面板 dl 里没有数字时，优先用页面上的官方 dl（DOM）数据
      if (!parsed || !parsed.hasAnyBucket) {
        const doc = documentRef;
        if (doc && typeof doc.querySelectorAll === 'function') {
          try {
            const official = doc.querySelectorAll(TURN_DL_SELECTOR + ', ' + SESSION_DL_SELECTOR);
            for (let i = 0; official && i < official.length; i += 1) {
              const candidate = official[i];
              if (!candidate || candidate === dl) continue;
              if (candidate.getAttribute && candidate.getAttribute('data-cost-tips-panel-dl') === '1') continue;
              const p = parseUsageDl(candidate);
              if (p && p.hasAnyBucket) { parsed = p; break; }
            }
          } catch { /* ignore */ }
        }
      }
      const prices = pricesState.status === 'ready' ? pricesState.prices : null;
      const snapshot = readSessionUsage(sessionsRef);
      renderPanelRows(dl, parsed, prices, strings, snapshot);
    }

    /**
     * 兜底弹层渲染（含会话数据源）：
     *   - 有官方 dl 数据（hasAnyBucket）→ 沿用原 renderFallbackDl 逻辑；
     *   - 没有官方 dl 数据但有 sessions 用量 → 主会话行 + 子 agent 行 + 花费行（估算）；
     *   - 两者都没有 → 「用量 暂无 token 用量数据 / 花费 未知」。
     * 若 dl 是兜底弹层且已有其他内容之外的官方行（官方胶囊没有弹层，实际不会发生），
     * 直接重写。
     */
    function renderPanelRows(dl, parsed, prices, strings, snapshot) {
      const doc = dl.ownerDocument || (typeof document !== 'undefined' ? document : null);
      if (!doc) return;
      while (dl.firstChild) dl.removeChild(dl.firstChild);
      const exact = (value) => (value === null || value === undefined ? '0' : Number(value).toLocaleString('en-US')) + ' tok';
      const addRow = (label, value, title) => {
        const dt = doc.createElement('dt');
        dt.textContent = label;
        const dd = doc.createElement('dd');
        dd.textContent = value;
        if (title) dd.setAttribute('title', title);
        dl.appendChild(dt);
        dl.appendChild(dd);
      };
      const costText = (quoted) => (quoted && quoted.text !== null ? quoted.text
        : (prices ? strings.unknown : (pricesState.status === 'loading' ? strings.loading : strings.unknown)));
      // 阶段小标题行：只占一列（span 2），用于区分「主会话 / 子 agent」两组用量，
      // 不改变 模型 / 四桶 / 花费 的 dt-dd 文本，避免破坏既有断言与屏幕阅读顺序。
      const addSection = (label, title) => {
        if (!label) return;
        const dt = doc.createElement('dt');
        dt.textContent = label;
        dt.setAttribute('data-cost-tips-section', '1');
        dt.setAttribute('aria-hidden', 'true');
        const dd = doc.createElement('dd');
        dd.textContent = '';
        dd.setAttribute('data-cost-tips-section', '1');
        if (title) {
          dd.setAttribute('title', title);
        } else {
          dd.setAttribute('aria-hidden', 'true');
        }
        dl.appendChild(dt);
        dl.appendChild(dd);
      };
      if (parsed && parsed.hasAnyBucket) {
        const first = parsed.routes.length > 0 ? parsed.routes[0] : null;
        // 有官方 dl 数据时补「会话用量（主会话）」行标题（DESIGNER.md 第 14 行约定）。
        addSection(strings.mainUsage, '官方弹层的 token 用量（主会话）');
        addRow(first ? strings.model : strings.input, first ? first.provider + '/' + first.model : exact(parsed.usage.uncachedInputTokens));
        if (first) addRow(strings.input, exact(parsed.usage.uncachedInputTokens));
        addRow(strings.cacheRead, exact(parsed.usage.cacheReadTokens));
        addRow(strings.cacheWrite, exact(parsed.usage.cacheWriteTokens));
        addRow(strings.output, exact(parsed.usage.outputTokens));
        const quoted = prices ? quoteParsedUsage(parsed, prices) : null;
        const subSummary = summarizeSubagentUsage(snapshot, prices, strings.lang);
        const composed = composeCostQuote(quoted, subSummary, prices, strings);
        addRow(strings.cost, composed.text, composed.title || '');
        const summary = summarizeSessionUsage(snapshot, prices);
        if (summary && summary.subagentCount > 0) {
          addSection(strings.subagentUsage(summary.subagentCount), '子会话 token 用量合计');
          addRow(strings.subagentUsage(summary.subagentCount), exact(summary.subagentTotal), '');
        }
        return;
      }
      const summary = summarizeSessionUsage(snapshot, prices);
      if (!summary || !snapshot || !snapshot.main) {
        addRow(strings.label, strings.empty);
        addRow(strings.cost, strings.unknown);
        return;
      }
      const main = snapshot.main;
      const subagents = snapshot.subagents;
      const price = prices ? resolvePrice(prices, '', snapshot.mainModel || '') : null;
      addSection(strings.mainUsage, 'token 用量来源：会话投影 tokenUsage（主会话）');
      addRow(strings.mainUsage, exact(summary.mainTotal), 'token 用量来源：会话投影 tokenUsage（主会话）');
      if (summary.subagentCount > 0) {
        addSection(strings.subagentUsage(summary.subagentCount), '子会话 token 用量合计');
        addRow(strings.subagentUsage(summary.subagentCount), exact(summary.subagentTotal),
          '子会话 token 用量合计：子 agent 用量的模型可能未知，费用按默认单价估算');
      }
      addRow(strings.cacheRead, exact(main.cacheReadTokens !== undefined ? main.cacheReadTokens : (main.cache ? main.cache : 0)));
      addRow(strings.cacheWrite, exact(main.cacheWriteTokens !== undefined ? main.cacheWriteTokens : 0));
      addRow(strings.output, exact(main.outputTokens !== undefined ? main.outputTokens : 0));
      // 主会话沿用原报价逻辑；子会话通过 summarizeSubagentUsage 按各自 model/单价计费，
      // 不再统一套用主会话 price。
      const mainQuoted = prices ? quoteParsedUsage({ routes: [], usage: main, hasAnyBucket: true }, prices) : null;
      const subSummary = summarizeSubagentUsage(snapshot, prices, strings.lang);
      const composed = composeCostQuote(mainQuoted, subSummary, prices, strings);
      addRow(strings.cost, composed.text, composed.title || '');
    }

    /** 兜底胶囊按钮文本：有会话数据时显示「用量 139K tok」，否则「用量」/「Usage」。 */
    function fallbackButtonText(strings, snapshot, prices) {
      const summary = summarizeSessionUsage(snapshot, prices);
      if (!summary || !summary.total || summary.total <= 0) return strings.label;
      return strings.label + ' ' + summary.text + ' tok';
    }

    /**
     * 兜底胶囊控制器（与 DOM 解耦的核心逻辑，便于测试直接驱动）：
     *   - ensure()：扫描 dock，有官方胶囊则清理我们的胶囊，否则按需插入/更新；
     *   - toggle()/close()：弹层开关；
     *   - refresh()：价格表就绪后刷新弹层内容；
     *   - destroy()：移除所有兜底节点并解绑监听。
     * @returns {{ ensure: Function, toggle: Function, close: Function, isOpen: Function, refresh: Function, destroy: Function }}
     */
    function createFallback() {
      const state = { mounted: false, open: false, ensure: () => {}, destroy: () => {} };
      if (!documentRef || !bodyRef) return state;
      let elRoot = null;
      let elButton = null;
      let elPanel = null;
      let elDl = null;
      let elTitleValue = null;
      let activeDockId = null;
      let listeners = [];

      function stringsNow() {
        return fallbackStrings();
      }

      function unbind() {
        for (const [target, type, fn] of listeners) {
          try {
            target.removeEventListener(type, fn);
          } catch { /* ignore */ }
        }
        listeners = [];
      }

      function bind(target, type, fn) {
        try {
          target.addEventListener(type, fn);
          listeners.push([target, type, fn]);
        } catch { /* ignore */ }
      }

      function makePanel(doc) {
        elPanel = doc.createElement('div');
        elPanel.setAttribute(PANEL_MARK, '1');
        elPanel.setAttribute('role', 'dialog');
        const titleRow = doc.createElement('div');
        titleRow.className = 'dct-title';
        const titleLabel = doc.createElement('span');
        titleLabel.textContent = stringsNow().title;
        elTitleValue = doc.createElement('span');
        elTitleValue.className = 'dct-title-value';
        titleRow.appendChild(titleLabel);
        titleRow.appendChild(elTitleValue);
        const rule = doc.createElement('div');
        rule.className = 'dct-rule';
        rule.setAttribute('aria-hidden', 'true');
        elDl = doc.createElement('dl');
        elDl.className = 'dct-details';
        elPanel.appendChild(titleRow);
        elPanel.appendChild(rule);
        elPanel.appendChild(elDl);
      }

      function closePanel() {
        if (elPanel && elPanel.parentNode) elPanel.parentNode.removeChild(elPanel);
        openState = false;
        state.open = false;
        if (elButton) elButton.setAttribute('aria-expanded', 'false');
      }

      function openPanel() {
        if (!elPanel || !elRoot) return;
        const doc = elRoot.ownerDocument || documentRef;
        bodyRef.appendChild(elPanel);
        openState = true;
        state.open = true;
        if (elButton) elButton.setAttribute('aria-expanded', 'true');
        renderPanelDl(elDl, stringsNow());
        positionPanel(elPanel, elRoot);
      }

      function toggle() {
        if (openState) closePanel(); else openPanel();
      }

      function ensureStyles(doc) {
        if (doc.getElementById && doc.getElementById(FALLBACK_ID)) return;
        const style = doc.createElement('style');
        style.id = FALLBACK_ID;
        style.textContent = FALLBACK_CSS;
        (doc.head || doc.body).appendChild(style);
      }

      /** 让兜底弹层 dl 自描述为「我们自己的弹层」，供 applyLineToDl 整体重写而不是只跑单行逻辑。 */
      function ensurePanelDlMark() {
        if (elDl && elDl.setAttribute) elDl.setAttribute('data-cost-tips-panel-dl', '1');
      }

      function ensurePill(dock) {
        const doc = dock.ownerDocument || documentRef;
        ensureStyles(doc);
        if (elRoot && elRoot.parentNode === dock) {
          ensurePanelDlMark();
          return;
        }
        if (elRoot && elRoot.parentNode) elRoot.parentNode.removeChild(elRoot);
        elRoot = doc.createElement('span');
        elRoot.setAttribute(PILL_MARK, '1');
        elRoot.setAttribute('data-composer-stat', 'cost-tips');
        elButton = doc.createElement('button');
        elButton.setAttribute('type', 'button');
        elButton.setAttribute('aria-haspopup', 'dialog');
        elButton.setAttribute('aria-expanded', openState ? 'true' : 'false');
        const snapshot = readSessionUsage(sessionsRef);
        const prices = pricesState.status === 'ready' ? pricesState.prices : null;
        elButton.textContent = fallbackButtonText(stringsNow(), snapshot, prices);
        elButton.addEventListener('click', (event) => {
          if (event && event.stopPropagation) event.stopPropagation();
          toggle();
        });
        elRoot.appendChild(elButton);
        dock.appendChild(elRoot);
        makePanel(doc);
        ensurePanelDlMark();
        bind(doc, 'keydown', (event) => {
          if (openState && event && event.key === 'Escape') closePanel();
        });
        bind(doc, 'click', (event) => {
          if (!openState) return;
          const target = event && event.target;
          if (containsNode(elRoot, target) || containsNode(elPanel, target)) return;
          closePanel();
        }, true);
      }

      function destroy() {
        closePanel();
        unbind();
        if (elRoot && elRoot.parentNode) elRoot.parentNode.removeChild(elRoot);
        if (elPanel && elPanel.parentNode) elPanel.parentNode.removeChild(elPanel);
        elRoot = null;
        elPanel = null;
        elDl = null;
        elTitleValue = null;
        elButton = null;
        state.mounted = false;
      }

      /** dock 内是否已有官方 usage 胶囊（[data-composer-stat="usage"]，且不是我们的兜底胶囊）。 */
      function officialPillPresent(dock) {
        if (typeof dock.querySelector === 'function') {
          try {
            if (dock.querySelector(USAGE_PILL_SELECTOR)) return true;
          } catch { /* ignore */ }
        }
        for (let j = 0; j < dock.children.length; j += 1) {
          const child = dock.children[j];
          if (!child || !child.hasAttribute) continue;
          if (child.getAttribute(PILL_MARK) === '1') continue;
          if (child.getAttribute('data-composer-stat') === 'usage') return true;
        }
        return false;
      }

      function ensure() {
        const doc = documentRef;
        if (!doc || !bodyRef) return;
        const docks = typeof doc.querySelectorAll === 'function' ? doc.querySelectorAll(DOCK_SELECTOR) : [];
        for (let i = 0; i < docks.length; i += 1) {
          const dock = docks[i];
          if (!dock || !dock.children) continue;
          if (!officialPillPresent(dock)) {
            // 只对第一个候选 dock 注入（多会话并存时避免重复）
            ensurePill(dock);
            state.mounted = true;
            syncPillAndPanel();
            return;
          }
        }
        // 官方胶囊已出现 / dock 已消失：清理我们的兜底胶囊
        if (elRoot || openState) {
          destroy();
          activeDockId = null;
        }
      }

      /**
       * 已有兜底胶囊时更新按钮文本与（打开中/已渲染的）弹层内容，数值未变不写 DOM。
       */
      function syncPillAndPanel() {
        if (!elRoot || !elButton) return;
        const doc = documentRef;
        const dock = elRoot.parentNode || (doc ? doc.querySelector(DOCK_SELECTOR) : null);
        if (dock && typeof dock.querySelector === 'function') {
          try {
            if (dock.querySelector(USAGE_PILL_SELECTOR)) {
              // 官方胶囊出现：移除兜底胶囊
              destroy();
              activeDockId = null;
              return;
            }
          } catch { /* ignore */ }
        }
        const snapshot = readSessionUsage(sessionsRef);
        const prices = pricesState.status === 'ready' ? pricesState.prices : null;
        const sig = snapshotSignature(snapshot) + ':' + (prices ? 'p' : pricesState.status);
        if (lastPillSignature !== sig) {
          lastPillSignature = sig;
          const label = fallbackButtonText(stringsNow(), snapshot, prices);
          if (elButton.textContent !== label) elButton.textContent = label;
        }
        if (elDl && (openState || elDl.children.length > 0)) {
          if (lastRenderSignature !== sig || openState) {
            lastRenderSignature = sig;
            renderPanelDl(elDl, stringsNow());
            if (openState && elPanel) positionPanel(elPanel, elRoot);
          }
        }
      }

      let lastRenderSignature = null;
      let lastPillSignature = null;
      let openState = false;

      function snapshotSignature(snapshot) {
        if (!snapshot || !snapshot.main) return '';
        const total = bucketTotal(snapshot.main) + (snapshot.subagents || [])
          .reduce((acc, item) => acc + bucketTotal(item.usage), 0);
        return String(total) + ':' + (snapshot.subagents || []).length + ':' + (snapshot.mainModel || '');
      }

      function refresh() {
        if (!elDl) return;
        if (openState) positionPanel(elPanel, elRoot);
        renderPanelDl(elDl, stringsNow());
      }

      state.ensure = ensure;
      state.toggle = toggle;
      state.close = closePanel;
      state.open = false;
      state.isOpen = () => openState;
      state.refresh = refresh;
      state.destroy = destroy;
      return state;
    }

    // ---------------------------------------------------------------------
    // 6) 插件入口
    // ---------------------------------------------------------------------

    return {
      // Cordis 客户端运行时按模块导出的 inject 服务名列表做访问门禁：
      // 未声明的服务读 ctx.sessions 会抛 cannot get property "sessions" without inject
      // （官方 ui-subagent 同样声明了 sessions）。只列出本插件实际需要的服务。
      inject: ['sessions'],
      apply(ctx) {
        if (injector) return; // 幂等
        // 会话用量数据源：ctx.sessions（已在上方 inject 声明；服务缺失/访问抛错时仍安全降级）
        try {
          sessionsRef = (ctx && ctx.sessions) || null;
        } catch {
          sessionsRef = null;
        }
        // 兜底胶囊控制器（未 mount 时 ensure 为 no-op）
        fallbackState = createFallback();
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
            if (fallbackState) {
              try {
                fallbackState.destroy();
              } catch { /* ignore */ }
              fallbackState = null;
            }
            sessionsRef = null;
            projectedRefreshLog.clear();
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
        // 兜底胶囊
        createFallback,
        ensureFallback,
        DOCK_SELECTOR,
        USAGE_PILL_SELECTOR,
        PILL_MARK,
        PANEL_MARK,
        // 会话用量数据源（纯函数，便于测试）
        readSessionUsage,
        summarizeSessionUsage,
        bucketTotal,
        formatCompactTokens,
        fallbackButtonText,
        renderPanelRows,
        applySubagentLineToDl,
        // 子 agent 汇总与面板合计行
        splitModelRef,
        resolveSubagentPrice,
        summarizeSubagentUsage,
        composeCostQuote,
        subagentTotalContent,
        applySubagentTotal,
        removeSubagentTotal,
        SUBAGENT_TOTAL_MARK,
        SUBAGENT_TOTAL_STYLE_ID,
        SUBAGENT_TOTAL_ACTIVITIES_SELECTOR,
      },
    };
  },
});
