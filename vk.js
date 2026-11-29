export const APP_ID = 54930253;
export const MAX_GROUPS = 3;
export const MAX_MEMBERS = 5000;

const initialization = new WeakMap();
const timedOut = new WeakSet();
const reloadMessage = 'VK долго не отвечает. Закройте окно запроса и перезагрузите страницу.';

class SearchError extends Error {
  constructor(message, reloadRequired = false) {
    super(message);
    this.reloadRequired = reloadRequired;
  }
}

// Не показываем error_msg и request_params: в них может оказаться токен.
export function safeMessage(error) {
  if (error instanceof SearchError) return error.message;
  const code = error?.error_type && error.error_type !== 'api_error'
    ? undefined : (error?.error_data?.error_code ?? error?.error_code);
  const messages = {
    5: 'VK не принял токен. Попробуйте заново разрешить доступ.',
    6: 'Слишком много запросов к VK. Подождите немного и повторите поиск.',
    14: 'VK требует CAPTCHA. Сбор остановлен.',
    15: 'VK запретил доступ к сообществу или методу. Сбор остановлен.',
    18: 'Сообщество удалено или заблокировано. Сбор остановлен.',
    27: 'Этот тип токена не подходит для метода VK.',
    28: 'Этот тип токена не подходит для метода VK.',
    29: 'Достигнут лимит запросов VK. Повторите поиск позже.',
    200: 'Нет доступа к участникам сообщества. Сбор остановлен.',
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
    throw new SearchError(safeMessage(error));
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
    const response = await send(bridge, 'VKWebAppCallAPIMethod', {
      method,
      params: {...params, v: '5.199', access_token: auth.access_token},
    }, Math.min(15000, remaining));
    if (response?.error) throw new SearchError(safeMessage(response.error));
    const data = response?.response;
    if (!Array.isArray(data?.items) || !Number.isSafeInteger(data.count) || data.count < data.items.length
      || data.items.length > params.count) throw invalidResponse();
    return data;
  };

  onProgress('Ищем сообщества по теме…');
  const found = await api('groups.search', {q: topic, count: MAX_GROUPS});
  if (found.count > 0 && found.items.length === 0) throw invalidResponse();
  const ids = new Set();
  const groups = [];
  const warnings = [];
  const seenGroups = new Set();
  let limited = found.count > MAX_GROUPS;

  for (const group of found.items) {
    if (!validId(group?.id) || typeof group.name !== 'string' || !group.name.trim()) throw invalidResponse();
    if (seenGroups.has(group.id)) continue;
    seenGroups.add(group.id);
    if (group.is_closed !== 0 || group.deactivated) {
      warnings.push(`Сообщество ${group.id} пропущено: закрыто или недоступно.`);
      continue;
    }
    let offset = 0;
    const seenPages = new Set();
    while (offset < MAX_MEMBERS) {
      onProgress(`Читаем участников сообщества ${groups.length + 1} из ${found.items.length}… Получено ID: ${ids.size}.`);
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
      for (const id of page.items) ids.add(id);
      // Сдвигаемся на размер страницы, даже если часть ID уже встречалась.
      offset += page.items.length;
      limited ||= page.count > MAX_MEMBERS;
      if (offset >= page.count) break;
    }
    groups.push({id: group.id, name: group.name});
  }
  onProgress(`Поиск завершён. Уникальных ID: ${ids.size}.`);
  return {ids: [...ids].sort((a, b) => a - b), groups, limited, warnings};
}
