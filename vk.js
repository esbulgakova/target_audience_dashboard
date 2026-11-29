export const APP_ID = 54930253;
export const MAX_GROUPS = 3;
export const MAX_MEMBERS = 5000;

const initialization = new WeakMap();
const timedOut = new WeakSet();
const reloadMessage = 'VK долго не отвечает. Закройте окно запроса и перезагрузите страницу.';

class SearchError extends Error {
  constructor(message, reloadRequired = false, details = {}) {
    super(message);
    this.reloadRequired = reloadRequired;
    this.code = details.code ?? null;
    this.subcode = details.subcode ?? null;
  }
}

// Сохраняем только числовые коды API, без сырых ошибок и request_params.
function apiDetails(error) {
  if (error instanceof SearchError) return {code: error.code, subcode: error.subcode};
  const data = error?.error_type && error.error_type !== 'api_error'
    ? null : (error?.error_data ?? error);
  if (data?.error_subcode !== undefined && !Number.isSafeInteger(data.error_subcode)) {
    return {code: null, subcode: null};
  }
  return {
    code: Number.isSafeInteger(data?.error_code) ? data.error_code : null,
    subcode: Number.isSafeInteger(data?.error_subcode) ? data.error_subcode : null,
  };
}

// Не показываем error_msg и request_params: в них может оказаться токен.
export function safeMessage(error) {
  if (error instanceof SearchError) return error.message;
  const {code, subcode} = apiDetails(error);
  if (code === 15 && [1133, 1134].includes(subcode)) {
    return 'VK запретил выполнение метода для текущего доступа.';
  }
  const messages = {
    5: 'VK не принял токен. Попробуйте заново разрешить доступ.',
    6: 'Слишком много запросов к VK. Подождите немного и повторите поиск.',
    14: 'VK требует CAPTCHA. Сбор остановлен.',
    15: 'VK запретил доступ к сообществу или методу. Сбор остановлен.',
    18: 'VK сообщил об удалённом или заблокированном пользователе. Сбор остановлен.',
    27: 'Этот тип токена не подходит для метода VK.',
    28: 'Этот тип токена не подходит для метода VK.',
    29: 'Достигнут лимит запросов VK. Повторите поиск позже.',
    200: 'VK вернул ошибку доступа. Сбор остановлен.',
    203: 'Нет доступа к сообществу. Сбор остановлен.',
    1051: 'Метод недоступен для выданного типа доступа VK.',
  };
  return (Number.isSafeInteger(code) && messages[code])
    || 'VK отклонил запрос или разрешение не было выдано. Попробуйте ещё раз.';
}

async function send(bridge, event, params, timeout) {
  if (timedOut.has(bridge)) throw new SearchError(reloadMessage, true);
  let timer;
  try {
    return await Promise.race([
      bridge.send(event, params),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          // Запрос внутри VK мог остаться активным. Повторяем только после перезагрузки.
          timedOut.add(bridge);
          reject(new SearchError(reloadMessage, true));
        }, timeout);
      }),
    ]);
  } catch (error) {
    if (error instanceof SearchError) throw error;
    throw new SearchError(safeMessage(error), false, apiDetails(error));
  } finally {
    clearTimeout(timer);
  }
}

export function initializeBridge(bridge) {
  if (!initialization.has(bridge)) {
    initialization.set(bridge, send(bridge, 'VKWebAppInit', {}, 60000).then(response => {
      if (response?.result !== true) throw new SearchError('Не удалось запустить приложение внутри VK. Перезагрузите страницу.');
    }));
  }
  return initialization.get(bridge);
}

function validId(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function invalidResponse() {
  return new SearchError('VK вернул неполные или некорректные данные. Список не сохранён; повторите поиск.');
}

export async function findPeople(bridge, query, onProgress = () => {}) {
  const topic = typeof query === 'string' ? query.replace(/\s+/g, ' ').trim() : '';
  if (topic.length < 2 || topic.length > 200) {
    throw new SearchError('Введите тему длиной от 2 до 200 символов.');
  }
  if (timedOut.has(bridge)) throw new SearchError(reloadMessage, true);

  onProgress('Запрашиваем разрешение VK на чтение сообществ…');
  const auth = await send(bridge, 'VKWebAppGetAuthToken', {app_id: APP_ID, scope: 'groups'}, 60000);
  const scopes = typeof auth?.scope === 'string' ? auth.scope.split(',').map(scope => scope.trim()) : [];
  if (typeof auth?.access_token !== 'string' || !auth.access_token.trim() || !scopes.includes('groups')) {
    throw new SearchError('Разрешение на чтение сообществ не выдано. Для поиска нужен доступ groups.');
  }

  // Токен живёт только в памяти этого поиска. Общий бюджет начинается после разрешения.
  const deadline = Date.now() + 90000;
  let lastRequest = null;
  const api = async (method, params) => {
    if (lastRequest !== null) {
      await new Promise(resolve => setTimeout(resolve, Math.max(0, 400 - (Date.now() - lastRequest))));
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new SearchError('Поиск занял больше 90 секунд. Список не сохранён; попробуйте более узкую тему.');
    lastRequest = Date.now();
    try {
      const response = await send(bridge, 'VKWebAppCallAPIMethod', {
        method,
        params: {...params, v: '5.199', access_token: auth.access_token},
      }, Math.min(15000, remaining));
      if (response?.error) throw new SearchError(safeMessage(response.error), false, apiDetails(response.error));
      const data = response?.response;
      if (!Array.isArray(data?.items) || !Number.isSafeInteger(data.count) || data.count < data.items.length
        || data.items.length > params.count) throw invalidResponse();
      return data;
    } catch (error) {
      const details = apiDetails(error);
      const context = [method];
      if (params.group_id) context.push(`сообщество ${params.group_id}`, `offset ${params.offset}`);
      if (details.code !== null) context.push(`VK ${details.code}`);
      if (details.subcode !== null) context.push(`подкод ${details.subcode}`);
      throw new SearchError(`${safeMessage(error)} (${context.join(', ')})`, error?.reloadRequired === true, details);
    }
  };

  onProgress('Ищем сообщества по теме…');
  const found = await api('groups.search', {q: topic, count: MAX_GROUPS});
  if (found.count > 0 && found.items.length === 0) throw invalidResponse();
  const ids = new Set();
  const groups = [];
  const warnings = [];
  const seenGroups = new Set();
  let limited = found.count > MAX_GROUPS;

  for (const [index, group] of found.items.entries()) {
    if (!validId(group?.id) || typeof group.name !== 'string' || !group.name.trim()) throw invalidResponse();
    if (seenGroups.has(group.id)) continue;
    seenGroups.add(group.id);
    if (group.is_closed !== 0 || group.deactivated) {
      warnings.push(`Сообщество ${group.id} пропущено: закрыто или недоступно.`);
      continue;
    }
    // Добавляем группу в общий результат только после завершения всех её страниц.
    const groupIds = new Set();
    let groupLimited = false;
    let offset = 0;
    const seenPages = new Set();
    try {
      while (offset < MAX_MEMBERS) {
        onProgress(`Читаем участников сообщества ${index + 1} из ${found.items.length}… Получено ID: ${ids.size}.`);
        const page = await api('groups.getMembers', {
          group_id: group.id, sort: 'id_asc', count: Math.min(1000, MAX_MEMBERS - offset), offset,
        });
        if (page.items.some(id => !validId(id))) throw invalidResponse();
        if (!page.items.length) {
          if (offset < page.count) throw invalidResponse();
          break;
        }
        const signature = page.items.join(',');
        if (seenPages.has(signature)) throw invalidResponse();
        seenPages.add(signature);
        for (const id of page.items) groupIds.add(id);
        // Сдвигаемся на размер страницы, даже если часть ID уже встречалась.
        offset += page.items.length;
        groupLimited ||= page.count > MAX_MEMBERS;
        if (offset >= page.count) break;
      }
    } catch (error) {
      // Общий код15 не доказывает причину отказа. Пробуем только следующие группы;
      // известный подкод запрета метода, лимиты, CAPTCHA и ошибки токена — фатальны.
      if (error.code !== 203 && !(error.code === 15 && error.subcode === null)) throw error;
      warnings.push(`Сообщество ${group.id} пропущено: VK отказал в чтении участников (groups.getMembers, VK ${error.code}, offset ${offset}).`);
      continue;
    }
    for (const id of groupIds) ids.add(id);
    limited ||= groupLimited;
    groups.push({id: group.id, name: group.name});
  }
  if (found.items.length && !groups.length) {
    throw new SearchError(`Ни один список участников не удалось получить. ${warnings.join(' ')}`);
  }
  onProgress(`Поиск завершён. Уникальных ID: ${ids.size}.`);
  return {ids: [...ids].sort((a, b) => a - b), groups, limited, warnings};
}
