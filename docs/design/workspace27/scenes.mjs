// Adapt the approved OpenDesign workspace locally. No server, credentials or uploads.
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';

const html = readFileSync(process.argv[2], 'utf8');
assert.equal(createHash('sha256').update(html).digest('hex'),
  'b16fb2fd652ece769f3e3013fce8f71495b0e2ab8e0da2c09527c82585daebad');
const base = html.split('<div class="space">')[0].replace('class="active"', 'class=""');
const scenes = {
  overview: ['Обзор', 'Нужен ответ', 'Какие данные оставить?', 'В таблице есть служебные поля. Для публикации нужно выбрать столбцы.', 'Выбрать поля', 'Открыть задачу', 'Отложить'],
  plan: ['План', 'Шаг 2 из 4', 'Проверить выгрузку', 'Сравните номера заявок с образцом. После подтверждения начнётся сверка итогов.', 'Сверить и отметить', 'Обсудить задачу', 'Журнал', 'Материалы'],
  status: ['Статус', 'В работе · 2 из 2', 'Подготовка образцов', 'Первый исполнитель сверяет поля. Второй собирает примеры.', 'Показать ход работы', 'Очередь', 'История', 'Статистика', 'Ресурсы', 'Лимиты'],
  reports: ['Отчёты', 'Проверено · 12 из 12', 'Выгрузка заявок', 'В таблице 24 заявки. Во всех строках есть дата и номер.', 'Проверить PDF', 'Оригиналы', 'Ночные проверки', 'Сравнить снимки'],
  history: ['История', 'Сегодня · 09:14', 'Сверка полей', 'Вторая попытка прошла. В первой не хватило образцов.', 'Открыть попытку', 'Журнал', 'Спросить'],
  resources: ['Ресурсы', 'Последние 5 минут', 'Память · 58 %', 'Для ещё одного запуска достаточно памяти. Оба места пока заняты.', 'Проверить допуск', 'Лимиты', 'К Статусу'],
  queue: ['Очередь', 'Ожидает · 2', 'Проверка полей', 'Начнётся после выгрузки заявок. Смена порядка потребует подтверждения.', 'Открыть план', 'Изменить порядок', 'Убрать из очереди'],
  curator: ['Куратор', 'Наблюдение включено', 'Две попытки без ответа', 'Куратор продолжит наблюдение через 10 минут.', 'Посмотреть журнал', 'Условия', 'Остановить наблюдение'],
  settings: ['Настройки', 'Есть изменения', 'Исполнители', 'Число мест изменится с двух до трёх. Текущие задачи продолжатся.', 'Проверить изменения', 'Вернуть исходные значения'],
  materials: ['Материалы', 'На рассмотрении', 'Состав отчёта', 'Включить в отчёт номер заявки и дату. Источник доступен в чате.', 'Сверить источник', 'Память', 'Импорт', 'Идеи', 'Черновик плана', 'Выпуски'],
  release: ['Выпуски', 'Демо · версия 2', 'Сверка перед выпуском', 'Версия 3 проверена на образцах. Сравните изменения перед подтверждением.', 'Сравнить версии', 'Журнал', 'Откат'],
  pdf: ['Предпросмотр PDF', 'Страница 1 из 2', 'Отчёт по заявкам', 'Проверены 24 заявки. Пропущенных дат нет.', 'Скачать PDF', 'Увеличить', 'К редактору'],
  desktop: ['Рабочий стол', 'Просмотр', 'Экран 1 из 2', 'Ввод у исполнителя. После передачи управления появится клавиатура.', 'Запросить управление', 'Второй экран', 'Масштаб', 'Сохранить кадр'],
};
const style = `<style>
.space{grid-template-columns:224px minmax(0,1fr) 300px}
a{color:inherit;text-decoration:none;display:flex;align-items:center;padding:10px;border-radius:9px;min-height:44px}
a:hover,a:focus-visible{background:var(--tint)} aside,section{overflow:auto}
main article{max-width:860px;width:100%;margin-inline:auto}
h1{font-size:clamp(22px,3vw,32px);line-height:1.2;letter-spacing:-.03em}
.primary{padding:10px 18px;min-height:44px;background:var(--accent);color:#19191e;font-weight:600;display:inline-flex}
.primary:hover,.primary:focus-visible{background:#d7caff}
#states{flex-wrap:wrap;margin-top:32px}.tag{margin-left:0}section a:last-child.danger{margin-top:24px;color:#ffabae;border-top:1px solid var(--line)}
@media(max-width:1000px){.space{grid-template-columns:200px minmax(0,1fr)}section{display:none}}
@media(min-width:1001px){section{display:flex}article .links{display:none}}
@media(max-width:800px){.space{display:block}.browse aside{width:100%;padding:8px 18px}article{padding:18px}}
</style>`;
for (const [file, keys] of [['sections',Object.keys(scenes).slice(0,5)],['tools',Object.keys(scenes).slice(5)]]) {
  const script = function (data, first) {
    const $ = s => document.querySelector(s);
    const target = id => (Object.keys(data).indexOf(id)<5?'sections':'tools')+'.html#'+id;
    const nav = ['overview','chat','plan','status','reports'];
    function draw() {
      const [id, state] = location.hash.slice(1).split('/');
      const key = data[id] ? id : first;
      const [title, status, goal, text, action, ...links] = data[key];
      document.body.classList.remove('browse');
      document.querySelectorAll('header button').forEach((b,i)=>{
        b.classList.toggle('active',nav[i]===key);
        b.onclick=()=>{location.href=nav[i] && i!==1?target(nav[i]):i===1?'chat.html':target('settings')};
      });
      $('aside').innerHTML='<div class="row head">Разделы<button class="mobile">Закрыть</button></div>'+
        Object.entries(data).map(([k,[t]])=>'<a class="'+(k===key?'active':'')+'" href="'+target(k)+'">'+t+'</a>').join('');
      $('aside').onclick=()=>document.body.classList.remove('browse');
      $('.head span').textContent=title;
      const related=links.map(t=>'<a class="'+(/Убрать|Откат|Остановить/.test(t)?'danger':'')+'" href="'+
        (Object.keys(data).find(k=>data[k][0]===t)?target(Object.keys(data).find(k=>data[k][0]===t)):'#'+key+'/detail')+'">'+t+'</a>').join('');
      $('section').innerHTML='<div class="row head">По теме</div>'+related;
      const states={loading:['Читаем данные…','', ''], empty:['Здесь пока пусто','Попробуйте другой период или проект.','Сбросить фильтр'],
        error:['Нет связи','Проверьте соединение и повторите загрузку.','Повторить'],detail:[action,'Сверьте выбор для проекта «Мастерская». Демонстрация без записи.','Вернуться']};
      const [h,p,b]=states[state]||[goal,text,action];
      $('article').innerHTML='<small>Мастерская · '+(state?'Демонстрация':status)+'</small><h1>'+h+'</h1><p>'+p+'</p>'+
        (b?'<a class="primary" href="#'+key+(state?'':'/detail')+'">'+b+'</a>':'')+
        '<div class="links">'+related+'</div><div class="tag">Состояния макета</div><div class="row" id="states">'+
        ['Данные','Загрузка','Пусто','Ошибка'].map((t,i)=>'<a href="#'+key+['','/loading','/empty','/error'][i]+'">'+t+'</a>').join('')+'</div>';
    }
    window.onhashchange=draw;
    draw();
  };
  writeFileSync(new URL(file+'.html',import.meta.url),base+style+
    '<div class="space"><aside></aside><main><div class="row head"><button class="mobile" onclick="document.body.classList.add(\'browse\')">Разделы</button><span></span></div><article></article></main><section></section></div>'+
    '<script>('+script+')('+JSON.stringify(scenes)+',"'+keys[0]+'")</script></body></html>\n');
}
writeFileSync(new URL('chat.html',import.meta.url),html.replace(/'АС СИТС'.*?'PoE 2'/,
  "'Мастерская','Сайт','Витрина','Атлас','Образцы','Почта','Календарь'").replace(/'АС','С'.*?'P2'/,"'М','С','В','А','О','П','К'"));
