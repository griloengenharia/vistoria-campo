/* Vistoria Campo: registro de vistoria que abre e funciona sem internet.
   Tudo o que o técnico registra é gravado primeiro neste aparelho (IndexedDB). O envio ao receptor acontece depois,
   quando houver sinal, e nada é apagado do aparelho sem o técnico pedir. O roteiro e a identidade do técnico não
   estão neste código: chegam pelo arquivo de ativação. */
(() => {
'use strict';

const VERSAO = '1.3.2';
const RECEPTOR_MIN = '1.3.1';   // versão mínima do receptor que grava tudo o que este aplicativo envia (a coluna das obrigações não verificadas chegou na 1.3.1)
const ORIGEM_DESDE = '1.3.1';   // versão do aplicativo que passou a registrar com certeza se a visita preparada veio do Drive ou de um arquivo: o que foi guardado antes dela tem origem desconhecida e nunca é apagado pela busca
const PREP_DESDE = '1.3.0';     // versão do aplicativo em que a conferência do arquivo de visita preparada mudou pela última vez: o que foi guardado antes dela precisa ser conferido de novo
const NV_AUTO = 'Não verificado nesta visita.';   // motivo escrito pelo botão coletivo das pendências; sai do ponto quando a resposta muda (1.3.2)
const FORMATO = 'vistoria-grilo-campo/1';
const RESP = { ok: 'Em ordem', atencao: 'Ponto de atenção', na: 'Não se aplica', nv: 'Não verificado' };
const RESP_ANT = { ok: 'Resolvido', atencao: 'Continua', na: 'Não se aplica', nv: 'Não verificado' };
const RESP_CF = { ok: 'Confere', atencao: 'Diverge', nv: 'Não verificado' }; // item declarado no processo x encontrado no local
const RESP_OB = { ok: 'Cumprida', atencao: 'Não cumprida', nv: 'Não verificado' }; // obrigação escrita no documento: a pergunta é se ela está sendo cumprida
const PREP_MAX = 2 * 1048576;          // maior arquivo de visita preparada aceito
const STATUS = { campo: 'Em andamento', concluida: 'Concluída', conferida: 'Enviada e conferida' };
const MAX_MIDIAS = 12;                 // por ponto
const VIDEO_MAX_S = 60;                // vídeo curto, por ponto
const AUDIO_MAX_S = 180;
const VIDEO_BPS = 2500000;             // cerca de 19 MB por minuto
const AUDIO_BPS_VIDEO = 96000;
const AUDIO_BPS_NOTA = 32000;
const VIDEO_NATIVO_MAX = 100 * 1048576;
const DOC_MAX = 30 * 1048576;
const PARTE = 2 * 1048576;             // envio em partes de 2 MiB (múltiplo de 256 KiB): cada parte passa mesmo com sinal fraco
const DIRETO_ATE = 2 * 1048576;        // até aqui o arquivo vai em um pedido só

/* ------------------------------------------------------------------ estado */
const S = {
  cfg: null, pronto: false, erroFatal: null, erroDisco: false, erroAtivacao: null,
  visitas: new Map(), vid: null, pontos: new Map(), pontosProntos: false,
  tela: 'lista', areaId: null, prepAberta: null,
  gps: null, gpsErro: null, pend: new Map(), uso: null, instalar: null, novaVersao: null,
  urls: new Map(), nova: null, ativando: false, linkPendente: null, roteiroNovo: null,
  preps: new Map(), erroPrep: null, buscandoPrep: false,
};
const Sync = { rodando: false, falhas: 0, t: null, erro: null, atual: null };
const $ = (id) => document.getElementById(id);
const tela = $('tela');
const ALFA = 'abcdefghijkmnpqrstuvwxyz23456789';
const rand = (n) => { const a = new Uint8Array(n); crypto.getRandomValues(a); return Array.from(a, (x) => ALFA[x % ALFA.length]).join(''); };
const agoraISO = () => new Date().toISOString();
const hoje = () => { const d = new Date(); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); };
const dataBR = (s) => (s && /^\d{4}-\d{2}-\d{2}/.test(s)) ? s.slice(8, 10) + '/' + s.slice(5, 7) + '/' + s.slice(0, 4) : (s || 'sem data');
const horaBR = (iso) => { try { const d = new Date(iso); if (isNaN(d)) return ''; return d.toLocaleDateString('pt-BR') + ' ' + d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' }); } catch (e) { return ''; } };
const clone = (o) => JSON.parse(JSON.stringify(o ?? null));
const tamanho = (b) => b >= 1048576 ? (b / 1048576).toFixed(b >= 104857600 ? 0 : 1).replace('.', ',') + ' MB' : Math.max(1, Math.round(b / 1024)) + ' KB';
const mmss = (s) => { s = Math.max(0, Math.round(s)); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); };
const digitando = () => { const a = document.activeElement; return !!(a && tela.contains(a) && /^(INPUT|TEXTAREA)$/.test(a.tagName)); };
const texto = (x) => String(x == null ? '' : x).trim();

function h(tag, attrs, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k === 'text') e.textContent = v;
    else if (k === 'hidden') e.hidden = true;
    else if (k === 'disabled') e.disabled = true;
    else if (k === 'value') e.value = v;
    else if (k === 'checked') e.checked = true;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, v === true ? '' : String(v));
  }
  for (const kid of kids.flat(3)) { if (kid == null || kid === false) continue; e.append(kid.nodeType ? kid : document.createTextNode(String(kid))); }
  return e;
}
let toastT = null;
function avisar(msg, ms) { // mensagem flutuante: some sozinha no prazo, ou com um toque nela (ela fica por cima dos botões e da câmera)
  document.querySelectorAll('.toast').forEach((n) => n.remove());
  const prazo = ms || 4500;
  const t = h('div', { class: 'toast', role: 'status' }, String(msg), prazo > 7000 ? h('span', { class: 'toast-fecha', text: 'Toque nesta mensagem para fechar.' }) : null);
  t.addEventListener('click', () => { t.remove(); clearTimeout(toastT); });
  document.body.append(t);
  clearTimeout(toastT); toastT = setTimeout(() => t.remove(), prazo);
}
function comPrazo(p, ms) { return new Promise((ok, no) => { const t = setTimeout(() => no(new Error('prazo')), ms); Promise.resolve(p).then((v) => { clearTimeout(t); ok(v); }, (e) => { clearTimeout(t); no(e); }); }); }
function doisToques(b, rotulo, confirma, acao) { // primeiro toque arma, segundo confirma
  let armado = false;
  b.addEventListener('click', () => {
    if (!armado) { armado = true; b.textContent = confirma; setTimeout(() => { if (armado && b.isConnected) { armado = false; b.textContent = rotulo; } }, 6000); return; }
    armado = false; acao();
  });
  return b;
}

/* ------------------------------------------------------------------ armazenamento no aparelho (IndexedDB) */
let bdP = null;
function abrirBD() {
  if (bdP) return bdP;
  bdP = new Promise((ok, no) => {
    let r; try { r = indexedDB.open('vg-campo', 1); } catch (e) { no(e); return; }
    r.onupgradeneeded = () => {
      const d = r.result;
      d.createObjectStore('kv');
      d.createObjectStore('visitas', { keyPath: 'vid' });
      d.createObjectStore('pontos', { keyPath: 'k' }).createIndex('vid', 'vid');
      const m = d.createObjectStore('midia', { keyPath: 'mid' }); m.createIndex('vid', 'vid'); m.createIndex('enviado', 'enviado');
    };
    r.onsuccess = () => { r.result.onversionchange = () => r.result.close(); ok(r.result); };
    r.onerror = () => no(r.error || new Error('indexeddb')); r.onblocked = () => no(new Error('bloqueado'));
  });
  return bdP;
}
function tx(stores, modo, fn) {
  return abrirBD().then((d) => new Promise((ok, no) => {
    let res;
    const t = d.transaction(stores, modo, modo === 'readwrite' ? { durability: 'strict' } : undefined);
    t.oncomplete = () => ok(res && 'result' in res ? res.result : res);
    t.onerror = () => no(t.error || new Error('transação')); t.onabort = () => no(t.error || new Error('abortada'));
    try { res = fn(t); } catch (e) { try { t.abort(); } catch (x) { /* já abortada */ } no(e); }
  }));
}
const bd = {
  get: (s, k) => tx([s], 'readonly', (t) => t.objectStore(s).get(k)),
  put: (s, v, k) => tx([s], 'readwrite', (t) => (k === undefined ? t.objectStore(s).put(v) : t.objectStore(s).put(v, k))),
  del: (s, k) => tx([s], 'readwrite', (t) => t.objectStore(s).delete(k)),
  todos: (s) => tx([s], 'readonly', (t) => t.objectStore(s).getAll()),
  porIndice: (s, i, v) => tx([s], 'readonly', (t) => t.objectStore(s).index(i).getAll(v)),
  chavesPorIndice: (s, i, v) => tx([s], 'readonly', (t) => t.objectStore(s).index(i).getAllKeys(v)),
};
function falhaDisco(e) {
  S.erroDisco = true; console.error('gravação no aparelho', e);
  avisar('Não foi possível gravar no aparelho. Verifique se há espaço livre no celular.', 8000);
  if (!digitando()) pintar();
}

/* Gravação com folga curta para textos, imediata para toques. Nada depende de sinal. */
const pendGrav = new Map(); let gravT = null; let gravando = Promise.resolve();
function agendaGrav(store, chave, valor, agora) {
  pendGrav.set(store + '\n' + chave, { store, valor });
  clearTimeout(gravT);
  if (agora) return descarregar();
  gravT = setTimeout(descarregar, 350);
  return Promise.resolve();
}
function descarregar() {
  clearTimeout(gravT);
  if (!pendGrav.size) return gravando;
  const itens = [...pendGrav.entries()].map(([k, x]) => ({ k, store: x.store, valor: clone(x.valor) })); pendGrav.clear();
  gravando = gravando.then(() => tx([...new Set(itens.map((i) => i.store))], 'readwrite', (t) => { for (const i of itens) t.objectStore(i.store).put(i.valor); return null; }))
    .then(() => { if (S.erroDisco) { S.erroDisco = false; if (!digitando()) pintar(); } },
      (e) => { for (const i of itens) if (!pendGrav.has(i.k)) pendGrav.set(i.k, { store: i.store, valor: i.valor }); falhaDisco(e); gravT = setTimeout(descarregar, 5000); });
  return gravando;
}
document.addEventListener('visibilitychange', () => { if (document.hidden) descarregar(); else { sincronizar(); } });
window.addEventListener('pagehide', () => { descarregar(); });

/* ------------------------------------------------------------------ visita e pontos */
function tocar(v) { v.sync = v.sync || {}; v.sync.rev = (v.sync.rev || 0) + 1; v.atualizadaEm = agoraISO(); if (v.sync.conferidaEm) v.sync.conferidaEm = null; }
function salvaVisita(v, agora) { tocar(v); pintaSync(); return agendaGrav('visitas', v.vid, v, agora); }
function gravaVisitaSemTocar(v) { return agendaGrav('visitas', v.vid, v, true); }
function mudaVisita(patch, agora) { const v = S.visitas.get(S.vid); if (!v) return; Object.assign(v, patch); salvaVisita(v, agora); }
function pontoLocal(pid, areaId) {
  let p = S.pontos.get(pid);
  if (!p) { p = { k: S.vid + '|' + pid, vid: S.vid, pid, area: areaId, resposta: '', campos: {}, nota: '', midias: [] }; S.pontos.set(pid, p); }
  if (!p.campos) p.campos = {}; if (!p.midias) p.midias = [];
  return p;
}
function salvaPonto(pid, agora) {
  const p = S.pontos.get(pid); const v = S.visitas.get(S.vid); if (!p || !v) return Promise.resolve();
  p.atualizadoEm = agoraISO(); tocar(v); pendGrav.set('visitas\n' + v.vid, { store: 'visitas', valor: v }); pintaSync();
  return agendaGrav('pontos', p.k, p, agora);
}
const valido = (a) => a && a.id && texto(a.texto);
const semFotos = (v) => !!(v && v.autorizacao && v.autorizacao.ok === 'Não'); // a empresa não autorizou fotos nem vídeos
function pontoAnterior(a) {
  return { id: a.id, t: a.texto, a: 'Apontado no relatório anterior. Verifique se foi resolvido, se continua ou se piorou.', f: 'R43', fonte: a.fonte || '', c: [['piorou', 'A situação piorou desde a última visita?', 'sn', 'at']], rot: 'ant' };
}
function pontoExigencia(a) { // com a resposta já entregue ao órgão, o ponto vira conferência: o declarado confere com o que se vê?
  if (texto(a.declarado)) return { id: a.id, t: a.texto, a: 'Declarado no processo: ' + a.declarado, f: 'C23', fonte: a.fonte || '', rot: 'cf', semFoto: true, c: [['evidencia', 'Qual evidência foi vista no local?', 'tx'], ['encontrado', 'O que foi encontrado de diferente do declarado?', 'tx', 'at']] };
  return { id: a.id, t: a.texto, a: 'Exigência técnica da licença. Registre o que foi visto no local, sem afirmar que a exigência está cumprida.', f: 'C23', fonte: a.fonte || '', c: [['evidencia', 'Qual evidência foi vista no local?', 'tx']] };
}
function areaDeConferencia(g) { // um grupo do processo protocolado (matérias-primas, máquinas, resíduos...) vira uma área do roteiro
  if (g.leitura === true) return { id: 'cf-' + g.id, nome: g.nome || 'Texto do documento', dinamica: 'conferencia', leitura: true, fonte: g.fonte || '', evidencia: false, foto: '', pontos: [], // texto padrão: o técnico consulta e não responde
    textos: g.itens.filter((it) => it && it.id && texto(it.t)).map((it) => ({ id: it.id, t: it.t, d: it.d || '', fonte: it.fonte || g.fonte || '' })) };
  const obrig = g.obrig === true;
  return Object.assign({ id: 'cf-' + g.id, nome: g.nome || 'Conferência do processo', dinamica: 'conferencia', fonte: g.fonte || '', evidencia: !!g.evidencia,
    foto: g.foto || (obrig ? 'Anotação do que não estiver sendo cumprido. Fotografe quando houver o que mostrar.' : g.evidencia ? 'Foto de cada item que divergir do processo e de cada item que não foi declarado.' : 'Anotação do que divergir do processo. Fotografe quando houver o que mostrar.'),
    pontos: g.itens.filter((it) => it && it.id && texto(it.t)).map((it) => ({ id: it.id, t: it.t, a: it.d || '', f: '', fonte: it.fonte || g.fonte || '', rot: obrig ? 'ob' : 'cf', semFoto: !g.evidencia, c: [['encontrado', obrig ? 'O que não está sendo cumprido?' : 'O que foi encontrado de diferente?', 'tx', 'at']] })) }, obrig ? { obrig: true } : {});
}
function areasDaVisita(v) {
  const prep = v.preparo || {}; const fora = prep.semArea || {}; const din = []; const fix = [];
  for (const ar of S.cfg.roteiro.areas) {
    if (ar.dinamica === 'anteriores') {
      const pts = (prep.anteriores || []).filter(valido).map(pontoAnterior);
      if (pts.length || v.tipo !== 'renovacao') din.push(Object.assign({}, ar, { pontos: pts }));
    } else if (ar.dinamica === 'exigencias') {
      const pts = (prep.exigencias || []).filter(valido).map(pontoExigencia);
      if (pts.length || v.tipo === 'renovacao') din.push(Object.assign({}, ar, { pontos: pts }));
    } else if (!fora[ar.id]) fix.push(ar);
  }
  const cf = (Array.isArray(prep.conferencia) ? prep.conferencia : []).filter((g) => g && g.id && Array.isArray(g.itens) && g.itens.length).map(areaDeConferencia);
  return din.concat(cf.filter((a) => !a.leitura && !a.obrig), cf.filter((a) => a.obrig), fix, cf.filter((a) => a.leitura)); // primeiro o que pede resposta (o que veio dos documentos e as áreas da empresa); o texto só para consulta fica no fim do roteiro
}
function pontosDaArea(v, ar) {
  const base = ar.pontos.map((p) => Object.assign({ pid: ar.id + '.' + p.id }, p));
  const cf = ar.dinamica === 'conferencia';
  const extras = [...S.pontos.values()].filter((p) => p.extra && !p.removido && p.area === ar.id)
    .sort((a, b) => String(a.criadoEm || '').localeCompare(String(b.criadoEm || '')))
    .map((p) => (ar.leitura || p.contra
      ? { pid: p.pid, id: p.pid, t: p.titulo || 'Situação que contraria o documento', a: 'Diga qual trecho do documento não está sendo seguido, onde e o que foi visto.', f: '', c: [], extra: true, contra: true, semFoto: true }
      : cf
      ? { pid: p.pid, id: p.pid, t: p.titulo || 'Item que não está no processo', a: 'Existe na empresa e não consta no processo. Diga o que é, onde está e a quantidade ou a capacidade.', f: '', c: [], extra: true, fora: true, semFoto: !ar.evidencia }
      : { pid: p.pid, id: p.pid, t: p.titulo || 'Outro achado', a: 'Achado fora do roteiro, registrado pelo técnico.', f: '', c: [], extra: true }));
  return base.concat(extras);
}
function perguntasDe(d, resposta) {
  if (resposta !== 'ok' && resposta !== 'atencao') return [];
  return (d.c || []).filter((q) => resposta === 'atencao' || q[3] !== 'at');
}
const imagensDe = (p) => ((p && p.midias) || []).filter((m) => m.tipo === 'foto' || m.tipo === 'video');
function faltasDoPonto(d, p, v) {
  const f = [];
  if (!p || !p.resposta) { f.push('sem resposta'); return f; }
  if (d.extra && !texto(p.titulo)) f.push(d.fora ? 'falta dizer qual é o item' : d.contra ? 'falta dizer qual trecho não está sendo seguido' : 'falta dizer o que foi visto');
  if (p.resposta === 'atencao' && !d.semFoto && !imagensDe(p).length) {
    if (!semFotos(v)) f.push('falta foto ou vídeo');
    else if (!texto(p.nota) || texto(p.nota) === NV_AUTO) f.push('falta descrever na nota, porque a empresa não autorizou fotos'); // a frase automática do botão coletivo não descreve nada (e não vai ao escritório)
  }
  const ob = d.rot === 'ob';   // obrigação do documento: o motivo automático do botão coletivo e o "Não sei" (aceitos até a 1.3.0) não valem como resposta
  for (const [k, perg] of perguntasDe(d, p.resposta)) { const x = texto((p.campos || {})[k]); if (!x || (ob && /^n[ãa]o sei\.?$/i.test(x))) f.push('falta responder "' + perg + '"'); }
  if (p.resposta === 'nv' && (!texto(p.nota) || (ob && texto(p.nota) === NV_AUTO))) f.push('falta dizer por que não foi verificado');
  return f;
}
function resumoDaVisita(v) {
  let total = 0, resp = 0, atencao = 0, fotos = 0, videos = 0, audios = 0, conf = 0, diverge = 0, fora = 0, obrig = 0, descumpre = 0, obnv = 0;
  for (const ar of areasDaVisita(v)) for (const d of pontosDaArea(v, ar)) {
    total += 1; if (d.rot === 'cf') conf += 1; else if (d.rot === 'ob') obrig += 1; const p = S.pontos.get(d.pid); if (!p) continue;
    if (p.resposta) resp += 1;
    if (p.resposta === 'atencao') { atencao += 1; if (d.fora) fora += 1; else if (d.rot === 'cf') diverge += 1; else if (d.rot === 'ob') descumpre += 1; }
    if (p.resposta === 'nv' && d.rot === 'ob') obnv += 1;
    for (const m of p.midias || []) { if (m.tipo === 'foto') fotos += 1; else if (m.tipo === 'video') videos += 1; else if (m.tipo === 'audio') audios += 1; }
  }
  return Object.assign({ total, resp, atencao, fotos, videos, audios, conf, diverge, fora }, obrig ? { obrig, descumpre, obnv } : {}); // conf: itens do processo; diverge: os que divergem; fora: existem e não foram declarados; obrig: obrigações dos documentos; descumpre: as não cumpridas; obnv: as não verificadas (só aparecem quando a visita tem obrigações)
}
let resumoT = null;
function atualizaResumo() {
  clearTimeout(resumoT); const vid = S.vid;
  resumoT = setTimeout(() => {
    if (S.vid !== vid || !S.pontosProntos) return; const v = S.visitas.get(vid); if (!v) return;
    const r = resumoDaVisita(v);
    if (JSON.stringify(v.resumo || {}) === JSON.stringify(r)) return;
    v.resumo = r; salvaVisita(v);
  }, 1200);
}
const somenteLeitura = (v) => v.status !== 'campo';
const tipoDaVisita = (v) => ((S.cfg.roteiro.tipos || []).find((t) => t.id === v.tipo) || null);

/* ------------------------------------------------------------------ visita preparada pelo escritório */
/* A visita preparada é um arquivo montado no escritório a partir dos documentos que já existem (processo protocolado,
   licença, relatório anterior). Ela chega ao aparelho por arquivo ou pelo receptor e já traz a empresa, as exigências,
   as pendências e os itens do processo, cada um com a fonte. O técnico confere no local e completa.
   A função abaixo é a mesma no aplicativo, no receptor e na ferramenta do escritório: as montagens copiam o trecho
   entre as marcas. Por isso ela não usa nada de fora dela. */
/*PREP-INICIO*/
function normalizaPreparada(o, tipos) {
  // Confere um arquivo de visita preparada e devolve { erro } ou { pacote }, só com os campos conhecidos.
  var FORMATO_PREP = 'vistoria-grilo-campo/preparada/1';
  var tx = function (x, n) { return String(x == null ? '' : x).replace(/\s+/g, ' ').trim().slice(0, n || 600); };
  var idOk = function (x) { return typeof x === 'string' && /^[a-z0-9][a-z0-9-]{0,23}$/.test(x); };
  var dia = function (x) { return /^\d{4}-\d{2}-\d{2}$/.test(String(x || '')) ? String(x) : ''; };
  var longo = function (x, n) { return String(x == null ? '' : x).replace(/\s+/g, ' ').trim().length > n; }; // texto que passaria do limite: o arquivo é recusado, nunca cortado em silêncio
  var repetido = function (lista) { var visto = {}; for (var k = 0; k < lista.length; k += 1) { if (visto[lista[k].id]) return true; visto[lista[k].id] = 1; } return false; };
  if (!o || typeof o !== 'object' || o.formato !== FORMATO_PREP) return { erro: 'Este arquivo não é uma visita preparada do Vistoria Campo.' };
  if (typeof o.prid !== 'string' || !/^[a-z0-9][a-z0-9-]{2,59}$/.test(o.prid)) return { erro: 'A visita preparada está sem o código de identificação.' };
  if (!tx(o.cliente)) return { erro: 'A visita preparada está sem o nome da empresa.' };
  var listaTipos = Array.isArray(tipos) ? tipos : [];
  if (listaTipos.length && !listaTipos.some(function (t) { return t && t.id === o.tipo; })) return { erro: 'A visita preparada pede um tipo de vistoria que não existe no roteiro em uso.' };
  var bruto = '';
  try { bruto = JSON.stringify(o); } catch (e) { return { erro: 'Não consegui ler a visita preparada.' }; }
  if (bruto.length > 2000000) return { erro: 'A visita preparada é grande demais.' };
  // Nenhuma informação comercial pode chegar ao aparelho do técnico. A expressão é montada em pedaços de propósito.
  var comercial = new RegExp('R\\' + '$\\s*\\d|honor[áa]' + 'rios?|pre[çc]' + 'os?(?![a-zà-ú])|or[çc]' + 'amentos?|proposta ' + 'comercial|valor (do|da|de) (contrato|servi[çc]o|proposta)', 'i').exec(bruto);
  if (comercial) return { erro: 'A visita preparada contém informação comercial ("' + comercial[0] + '"). Retire esse trecho antes de enviar ao técnico.' };
  var p = (o.preparo && typeof o.preparo === 'object') ? o.preparo : {};
  var pr = (o.processo && typeof o.processo === 'object') ? o.processo : {};
  var lic = (p.licenca && typeof p.licenca === 'object') ? p.licenca : {};
  var saida = { formato: FORMATO_PREP, prid: o.prid, rev: Math.max(1, Math.floor(Number(o.rev) || 1)), geradoEm: tx(o.geradoEm, 40), tipo: tx(o.tipo, 40), cliente: tx(o.cliente, 200), cnpj: tx(o.cnpj, 30), endereco: tx(o.endereco, 300), data: dia(o.data), para: tx(o.para, 120), processo: {},
    preparo: { licenca: { numero: tx(lic.numero, 60), validade: dia(lic.validade) }, cadris: [], exigencias: [], anteriores: [], pedir: [], conferencia: [] } };
  ['descricao', 'numero', 'mce', 'mceData', 'licenca', 'observacao'].forEach(function (k) { var val = k === 'mceData' ? dia(pr[k]) : tx(pr[k], 400); if (val) saida.processo[k] = val; });
  var total = 0; var i; var j;
  var listas = ['exigencias', 'anteriores', 'pedir'];
  for (j = 0; j < listas.length; j += 1) {
    var nome = listas[j]; var origem = Array.isArray(p[nome]) ? p[nome] : [];
    for (i = 0; i < origem.length; i += 1) {
      var a = origem[i];
      if (!a || !idOk(a.id) || !tx(a.texto, 1200)) return { erro: 'Há um item incompleto em "' + nome + '", na posição ' + (i + 1) + ': falta o código ou o texto.' };
      if (longo(a.texto, 1200) || longo(a.declarado, 1500)) return { erro: 'Em "' + nome + '", o item da posição ' + (i + 1) + ' tem texto longo demais para o celular (limite de 1.200 caracteres no texto e 1.500 no que foi declarado). O texto não pode chegar cortado ao técnico: divida o item em partes.' };
      var linha = { id: a.id, texto: tx(a.texto, 1200), e: 1 };
      if (tx(a.fonte, 300)) linha.fonte = tx(a.fonte, 300);
      if (nome === 'exigencias' && tx(a.declarado, 1500)) linha.declarado = tx(a.declarado, 1500);
      saida.preparo[nome].push(linha); total += 1;
    }
    if (repetido(saida.preparo[nome])) return { erro: 'Há códigos repetidos em "' + nome + '".' };
  }
  var cad = Array.isArray(p.cadris) ? p.cadris : [];
  for (i = 0; i < cad.length; i += 1) {
    var c = cad[i];
    if (!c || !idOk(c.id) || !(tx(c.numero, 60) || tx(c.residuo, 300))) return { erro: 'Há um CADRI incompleto na posição ' + (i + 1) + '.' };
    saida.preparo.cadris.push({ id: c.id, numero: tx(c.numero, 60), residuo: tx(c.residuo, 300), validade: dia(c.validade), e: 1 });
  }
  if (repetido(saida.preparo.cadris)) return { erro: 'Há códigos repetidos nos CADRIs.' };
  var grupos = Array.isArray(p.conferencia) ? p.conferencia : [];
  for (j = 0; j < grupos.length; j += 1) {
    var g = grupos[j];
    if (!g || typeof g.id !== 'string' || !/^[a-z0-9]{1,16}$/.test(g.id) || !tx(g.nome, 120) || !Array.isArray(g.itens) || !g.itens.length) return { erro: 'O grupo de conferência da posição ' + (j + 1) + ' está incompleto.' };
    var grupo = { id: g.id, nome: tx(g.nome, 120), fonte: tx(g.fonte, 300), foto: tx(g.foto, 300), evidencia: g.evidencia === true, itens: [] };
    if (g.leitura != null && typeof g.leitura !== 'boolean') return { erro: 'No grupo "' + grupo.nome + '", a marca de "só para leitura" está escrita de um jeito que o celular não entende. Gere o arquivo de novo no escritório.' };
    if (g.leitura === true) { grupo.leitura = true; grupo.evidencia = false; grupo.foto = ''; } // texto padrão do documento: só para leitura, sem resposta item por item
    if (g.obrig != null && typeof g.obrig !== 'boolean') return { erro: 'No grupo "' + grupo.nome + '", a marca de "obrigações a verificar" está escrita de um jeito que o celular não entende. Gere o arquivo de novo no escritório.' };
    if (g.obrig === true && g.leitura === true) return { erro: 'O grupo "' + grupo.nome + '" veio marcado ao mesmo tempo como "só para leitura" e como "obrigações a verificar". Gere o arquivo de novo no escritório.' };
    if (g.obrig === true) { grupo.obrig = true; grupo.evidencia = false; } // obrigações escritas no documento: o técnico verifica se cada uma está sendo cumprida; foto só quando houver o que mostrar
    for (i = 0; i < g.itens.length; i += 1) {
      var it = g.itens[i];
      if (!it || !idOk(it.id) || !tx(it.t, 400)) return { erro: 'No grupo "' + grupo.nome + '", o item da posição ' + (i + 1) + ' está sem o código ou sem o texto.' };
      if (longo(it.t, 400) || longo(it.d, 700)) return { erro: 'No grupo "' + grupo.nome + '", o item da posição ' + (i + 1) + ' tem texto longo demais para o celular (limite de 400 caracteres no texto e 700 no complemento). O texto não pode chegar cortado ao técnico: divida o item em partes.' };
      var item = { id: it.id, t: tx(it.t, 400) };
      if (tx(it.d, 700)) item.d = tx(it.d, 700);
      if (tx(it.fonte, 300)) item.fonte = tx(it.fonte, 300);
      grupo.itens.push(item); total += 1;
    }
    if (repetido(grupo.itens)) return { erro: 'Há códigos repetidos no grupo "' + grupo.nome + '".' };
    saida.preparo.conferencia.push(grupo);
  }
  if (repetido(saida.preparo.conferencia)) return { erro: 'Há grupos de conferência com o mesmo código.' };
  if (total > 600) return { erro: 'A visita preparada tem itens demais (' + total + '). O limite é 600.' };
  return { pacote: saida };
}
/*PREP-FIM*/
const visitaDaPrep = (prid) => [...S.visitas.values()].find((v) => v.pacote && v.pacote.prid === prid) || null;
const marcasDe = (conf) => (conf || []).map((g) => [texto(g.id), g.leitura === true ? 'l' : g.obrig === true ? 'o' : 'c']);
const ganhouMarcas = (rec, v) => { // mesma revisão, conferida de novo por versão mais nova: algum grupo que a visita trata como item comum agora vem como obrigação ou só consulta, e nenhum perdeu a marca
  const a = new Map(marcasDe((v.preparo || {}).conferencia)); const b = marcasDe(rec.pacote.preparo.conferencia); let ganhou = false;
  if (a.size !== b.length) return false;
  for (const [id, m] of b) { if (!a.has(id)) return false; const era = a.get(id); if (era === m) continue; if (era !== 'c') return false; ganhou = true; }
  return ganhou;
};
const revNovaDe = (v) => { // a visita preparada guardada é mais nova que a usada para iniciar a visita (revisão maior, ou a mesma revisão com marcas que a visita não tem)
  const rec = v && v.pacote ? S.preps.get(v.pacote.prid) : null; if (!rec) return null; const rv = v.pacote.rev || 1;
  return rec.pacote.rev > rv || (rec.pacote.rev === rv && ganhouMarcas(rec, v)) ? rec : null;
};
const marcaPrep = (pr) => { // marca do que veio do escritório na "Preparação da visita": muda quando o técnico inclui, corrige ou marca alguma coisa lá
  const s = JSON.stringify([(pr && pr.licenca) || {}, (pr && pr.cadris) || [], (pr && pr.exigencias) || [], (pr && pr.anteriores) || [], (pr && pr.pedir) || []]); let a = 5381; let b = 52711;
  for (let i = 0; i < s.length; i += 1) { const c = s.charCodeAt(i); a = (Math.imul(a, 33) ^ c) >>> 0; b = (Math.imul(b, 31) + c) >>> 0; }
  return a.toString(36) + '.' + b.toString(36) + '.' + s.length.toString(36);
};
const prepMexida = (v) => !v || !v.pacote || !v.pacote.prep0 || v.pacote.prep0 !== marcaPrep(v.preparo); // sem a marca (visita iniciada em versão anterior), vale o lado seguro: conta como mexida
const temRegistro = () => [...S.pontos.values()].some((p) => !p.removido && (p.extra || p.resposta || texto(p.nota) || texto(p.titulo) || (p.midias || []).length || Object.values(p.campos || {}).some((x) => texto(x)))); // a visita aberta já tem alguma resposta, nota, foto ou registro
async function atualizaDaPrep(vid) { // troca o que veio do escritório pela revisão nova; só enquanto a visita não tem nenhuma resposta
  const v = S.visitas.get(vid); const rec = revNovaDe(v); if (!v || !rec || somenteLeitura(v) || S.vid !== vid || !S.pontosProntos || temRegistro() || prepMexida(v)) { pintar(); return; }
  const p = rec.pacote; const pr = p.preparo; const ant = v.preparo || {}; const pk = v.pacote;
  for (const k of ['cliente', 'cnpj', 'endereco']) if ((v[k] || '') === (pk[k] || '')) v[k] = p[k] || '';   // o que o técnico mudou à mão na identificação continua
  const tipoMantido = pk.tipo !== undefined && (v.tipo || '') !== (pk.tipo || '');   // o técnico trocou o tipo de vistoria: a escolha dele continua, como na identificação
  if (p.tipo && !tipoMantido) v.tipo = p.tipo;
  v.pacote = { prid: p.prid, rev: p.rev, geradoEm: p.geradoEm || '', origem: rec.origem, processo: clone(p.processo || {}), cliente: p.cliente, cnpj: p.cnpj || '', endereco: p.endereco || '', tipo: p.tipo || '' };
  v.preparo = { licenca: clone(pr.licenca), cadris: clone(pr.cadris), exigencias: clone(pr.exigencias), anteriores: clone(pr.anteriores), pedir: clone(pr.pedir), docs: ant.docs || [], semArea: ant.semArea || {}, conferencia: clone(pr.conferencia) };
  v.pacote.prep0 = marcaPrep(v.preparo);
  await salvaVisita(v, true); atualizaResumo(); avisar('Visita atualizada com a revisão ' + p.rev + ' enviada pelo escritório.' + (tipoMantido && p.tipo && p.tipo !== v.tipo ? ' O tipo de vistoria que você escolheu foi mantido: confira em "Preparação da visita".' : ''), 8000); pintar(); agendaSync(2000);
}
function resumoPrep(p) { // frase curta com o que a visita preparada já traz
  const pr = p.preparo || {}; let itens = 0; let leitura = 0; let obrig = 0; for (const g of pr.conferencia || []) { if (g.leitura === true) leitura += g.itens.length; else if (g.obrig === true) obrig += g.itens.length; else itens += g.itens.length; } const partes = [];
  const n = (q, um, varios) => { if (q) partes.push(q + ' ' + (q === 1 ? um : varios)); };
  n((pr.exigencias || []).length, 'exigência técnica', 'exigências técnicas'); n(itens, 'item do processo para conferir', 'itens do processo para conferir'); n(obrig, 'obrigação dos documentos para verificar', 'obrigações dos documentos para verificar'); n(leitura, 'item de texto do documento para consulta', 'itens de texto dos documentos para consulta');
  n((pr.anteriores || []).length, 'pendência do último relatório', 'pendências do último relatório'); n((pr.cadris || []).length, 'CADRI', 'CADRIs'); n((pr.pedir || []).length, 'documento a pedir', 'documentos a pedir');
  return partes.length ? partes.join(', ') : 'os dados da empresa';
}
// A maior revisão de cada visita preparada que este aparelho já guardou fica em registro próprio (kv "prepMax"): trocar a ativação do aparelho não apaga essa anotação
const revMaxDe = (prid) => Number((S.prepMax || {})[prid]) || 0;
function notaRevMax(prid, rev) { if (!prid) return; const m = S.prepMax || (S.prepMax = {}); if (!((Number(m[prid]) || 0) >= rev)) { m[prid] = rev; S.prepMaxSuja = true; } }
async function gravaPreps() { try { await bd.put('kv', [...S.preps.values()], 'preps'); if (S.prepMaxSuja) { S.prepMaxSuja = false; await bd.put('kv', S.prepMax || {}, 'prepMax'); } } catch (e) { falhaDisco(e); } }
const doDrive = (rec) => !!rec.rv && rec.rv !== 'arquivo';   // o conteúdo guardado foi entregue pelo receptor (Drive); 'arquivo' ou vazio: este aparelho abriu um arquivo, ou não se sabe
const prepVelha = (rec) => versaoAntes(rec && rec.app, PREP_DESDE);   // guardada por versão do aplicativo que conferia o arquivo de outro jeito
function guardaPrep(pacote, origem) { // devolve 'nova', 'atualizada', 'igual' ou 'antiga'; nunca troca por uma revisão mais antiga
  const ant = S.preps.get(pacote.prid);
  if (ant && ant.pacote.rev > pacote.rev) return 'antiga';
  const igual = !!ant && JSON.stringify(ant.pacote) === JSON.stringify(pacote);
  // origem 'escritorio': o conteúdo guardado é o que o Drive entrega (some do aparelho quando o escritório retira). Arquivo de revisão MAIOR aberto por cima não pertence ao Drive: fica como 'arquivo'
  const rec = { prid: pacote.prid, pacote, origem: origem === 'escritorio' || (ant && ant.origem === 'escritorio' && ant.pacote.rev === pacote.rev) ? 'escritorio' : origem, recebidoEm: igual ? ant.recebidoEm : agoraISO(), app: VERSAO, rv: origem === 'escritorio' ? texto(S.cfg && S.cfg.receptorVersao) : (igual && !prepVelha(ant) ? (ant.rv || 'arquivo') : 'arquivo') };
  if (ant && origem === 'arquivo') { // arquivo aberto por cima: o que este aparelho sabe do Drive sobre esta visita continua anotado
    const drv = Number(ant.driveRev) || (ant.origem === 'escritorio' ? ant.pacote.rev : 0);
    if (drv && drv < pacote.rev) rec.driveRev = drv;   // o Drive entrega uma revisão menor: se o escritório tirar a visita do Drive, a busca avisa
    if (ant.retirada && ant.pacote.rev === pacote.rev) rec.retirada = true;   // o mesmo arquivo aberto de novo: o aviso de retirada continua no cartão (revisão maior enviada por arquivo é novidade do escritório)
  }
  S.preps.set(pacote.prid, rec);
  notaRevMax(pacote.prid, pacote.rev); // app: a versão do aplicativo que conferiu e guardou o arquivo; rv: a versão do receptor que entregou, ou 'arquivo' quando este aplicativo conferiu o arquivo direto
  return !ant ? 'nova' : igual ? 'igual' : 'atualizada';
}
async function recebePreparada(ev) { // visita preparada entregue em arquivo
  const f = (ev.target.files || [])[0]; ev.target.value = ''; if (!f || !S.cfg) return;
  S.erroPrep = null; let o = null;
  if (f.size > PREP_MAX) S.erroPrep = 'O arquivo escolhido é grande demais para ser uma visita preparada.';
  else { try { o = JSON.parse(await f.text()); } catch (e) { S.erroPrep = 'Não consegui ler o arquivo. Escolha o arquivo de visita preparada recebido do escritório, sem alterar o conteúdo.'; } }
  const r = o ? normalizaPreparada(o, S.cfg.roteiro.tipos) : null;
  if (r && r.erro) S.erroPrep = r.erro;
  if (S.erroPrep || !r) { pintar(); return; }
  const como = guardaPrep(r.pacote, 'arquivo'); await gravaPreps();
  const emCurso = visitaDaPrep(r.pacote.prid); const nv = emCurso ? revNovaDe(emCurso) : null; const revUso = emCurso ? (emCurso.pacote.rev || 1) : 0; const revGuardada = S.preps.get(r.pacote.prid).pacote.rev;
  avisar(emCurso && somenteLeitura(emCurso) ? (revGuardada > revUso ? 'Esta visita já foi concluída neste aparelho com a revisão ' + revUso + ', e a visita concluída não muda. Avise o escritório de que a revisão ' + revGuardada + ' chegou depois da conclusão.' : 'Esta visita preparada já foi concluída neste aparelho.')
    : nv && nv.pacote.rev > revUso ? 'Esta visita já foi iniciada neste aparelho com a revisão ' + revUso + '. Este aparelho tem guardada a revisão ' + nv.pacote.rev + ': abra a visita para ver o que fazer.'
    : nv ? 'Esta visita já foi iniciada neste aparelho. O arquivo foi conferido de novo e traz novidades: abra a visita para ver o que fazer.'
    : emCurso ? 'Esta visita preparada já foi iniciada neste aparelho. A visita em andamento continua como está.'
    : como === 'atualizada' ? 'Visita preparada de ' + r.pacote.cliente + ' atualizada neste aparelho.'
    : como === 'igual' ? 'Esta visita preparada já estava neste aparelho.'
    : como === 'antiga' ? 'Este aparelho já tem uma revisão mais nova desta visita preparada. A mais nova foi mantida.' : 'Visita preparada de ' + r.pacote.cliente + ' guardada neste aparelho.', 6000);
  pintar();
}
$('in-preparada').addEventListener('change', recebePreparada);
const pedePreparada = () => { const i = $('in-preparada'); i.value = ''; i.click(); };
async function removePrep(prid) { S.preps.delete(prid); await gravaPreps(); avisar('Visita preparada removida deste aparelho.'); pintar(); }
async function iniciaPreparada(prid) { // cria a visita já preenchida com o que veio do escritório
  const rec = S.preps.get(prid); if (!rec) return;
  const ja = visitaDaPrep(prid); if (ja) { abrirVisita(ja.vid); return; }
  const p = rec.pacote; const pr = p.preparo; const data = hoje(); const vid = data.replace(/-/g, '') + '-' + rand(6);
  const v = { vid, tipo: p.tipo || '', cliente: p.cliente, cnpj: p.cnpj || '', endereco: p.endereco || '', data, status: 'campo', acompanhante: '', autorizacao: { ok: '', por: '' }, observacoes: '',
    tecnico: clone(S.cfg.tecnico), roteiro: S.cfg.roteiro.versao, criadaEm: agoraISO(), atualizadaEm: agoraISO(),
    pacote: { prid: p.prid, rev: p.rev, geradoEm: p.geradoEm || '', origem: rec.origem, processo: clone(p.processo || {}), cliente: p.cliente, cnpj: p.cnpj || '', endereco: p.endereco || '', tipo: p.tipo || '' },
    preparo: { licenca: clone(pr.licenca), cadris: clone(pr.cadris), exigencias: clone(pr.exigencias), anteriores: clone(pr.anteriores), pedir: clone(pr.pedir), docs: [], semArea: {}, conferencia: clone(pr.conferencia) },
    resumo: { total: 0, resp: 0, atencao: 0, fotos: 0, videos: 0, audios: 0 }, sync: { rev: 0, revEnviada: 0 } };
  v.pacote.prep0 = marcaPrep(v.preparo);   // para saber, depois, se o técnico mexeu na preparação
  S.visitas.set(vid, v);
  await salvaVisita(v, true); abrirVisita(vid); agendaSync(2000);
}
const SITUACOES_BUSCA = ['novas', 'revs', 'fech', 'menores', 'retiradas', 'ficaram', 'emCurso', 'emCursoArq', 'voltaram'];   // 'voltaram' (o Drive voltou a entregar a visita) não aparece no texto: só serve à soma
const buscaVazia = () => { const r = {}; for (const k of SITUACOES_BUSCA) r[k] = new Set(); return r; };
const somaBuscas = (a, b) => { // junta duas buscas seguidas, b depois de a: cada visita conta uma vez, e vale o que a busca mais nova disse dela (ela pode ter chegado numa e saído na outra)
  if (!a) return b; if (!b) return a;
  const deB = new Set(); for (const k of SITUACOES_BUSCA) if (k !== 'menores') for (const p of b[k]) deB.add(p);   // "revisão mais antiga" só complementa "chegou": não desmente a busca anterior
  const r = {}; for (const k of SITUACOES_BUSCA) r[k] = new Set([...[...a[k]].filter((p) => !deB.has(p)), ...b[k]]); return r;
};
const contagens = (r) => { const c = {}; for (const k of SITUACOES_BUSCA) c[k] = r && r[k] ? r[k].size : 0; return c; };
async function buscaPreparadas() { // uma busca por vez: a automática e a do botão nunca correm juntas (a segunda espera a primeira terminar e busca de novo, com a lista nova)
  let esperada = null;   // o que a(s) busca(s) esperada(s) trouxe(ram): entra na soma, para a mensagem desta não esconder o que aquela mudou
  while (S.buscaPrep) { try { esperada = somaBuscas(esperada, await S.buscaPrep); } catch (e) { /* o erro é tratado por quem começou aquela busca */ } }
  const minha = buscaPreparadasUmaVez(); S.buscaPrep = minha;
  try { const propria = await minha; return { propria, soma: somaBuscas(esperada, propria) }; } finally { if (S.buscaPrep === minha) S.buscaPrep = null; }
}
async function buscaPreparadasUmaVez() { // pergunta ao receptor quais visitas preparadas valem para este técnico; devolve, para cada situação, as visitas (prid) em que ela aconteceu
  const r = await chamar('preparadas', {}, 60000); const porId = new Map();
  if (!r || !Array.isArray(r.lista)) throw { code: 'resposta' };   // resposta sem a lista: nada muda neste aparelho (lista vazia é outra coisa: o escritório não tem visita para este técnico)
  for (const x of r.lista) { if (!x || typeof x.prid !== 'string') continue; const a = porId.get(x.prid); if (!a || (Number(x.rev) || 1) > (Number(a.rev) || 1)) porId.set(x.prid, x); }   // a mesma visita listada duas vezes: vale a revisão maior
  const lista = [...porId.values()];
  const vivas = new Set(lista.map((x) => x.prid)); const ids = buscaVazia(); let mudou = false; const rvAgora = texto(S.cfg.receptorVersao);
  try {
  for (const x of lista) {
    const ant = S.preps.get(x.prid); const revDrive = Number(x.rev) || 1; const vis = visitaDaPrep(x.prid); const iniciada = !!vis; const fechada = iniciada && somenteLeitura(vis);
    const dono = () => { if (ant.origem !== 'escritorio') { if (!ant.rv && !prepVelha(ant)) ant.rv = 'arquivo'; ant.origem = 'escritorio'; mudou = true; } };   // o conteúdo guardado veio de arquivo: continua marcado assim
    if (ant && ant.retirada) { delete ant.retirada; ids.voltaram.add(x.prid); mudou = true; }   // o Drive voltou a entregar esta visita
    if (ant && ant.pacote.rev > revDrive) { // o aparelho já tem revisão maior que a que o escritório entrega agora: ela nunca é trocada por uma menor
      const og = doDrive(ant) ? 'escritorio' : 'arquivo';   // a que veio de arquivo não pertence ao Drive; a que o próprio Drive entregou continua dele (sai se o escritório retirar a visita)
      if (ant.origem !== og || ant.driveRev !== revDrive) { ant.origem = og; ant.driveRev = revDrive; mudou = true; }
      continue;
    }
    if (ant && ant.driveRev) { delete ant.driveRev; mudou = true; }
    const emDia = !!ant && ant.pacote.rev === revDrive;
    // a mesma revisão é buscada de novo quando foi guardada por outra versão do aplicativo ou entregue por outra versão do receptor (a versão anterior não conhecia as marcas novas); visita já concluída não precisa
    const conferida = emDia && !prepVelha(ant) && (ant.origem !== 'escritorio' || ant.rv === 'arquivo' || (ant.rv || '') === rvAgora);
    if (emDia && (conferida || fechada)) { dono(); continue; }
    let resp; try { resp = await chamar('preparada', { prid: x.prid }, 60000); } catch (e) { if (e && (e.code === 'rede' || e.code === 'chave')) throw e; continue; }
    const n = normalizaPreparada(resp.pacote, S.cfg.roteiro.tipos); if (n.erro) continue;
    const maxAntes = revMaxDe(x.prid);
    if (guardaPrep(n.pacote, 'escritorio') === 'antiga') continue;   // guardaPrep nunca troca por revisão mais antiga
    mudou = true;
    if (!iniciada && maxAntes > n.pacote.rev) ids.menores.add(x.prid);   // este aparelho já teve revisão maior desta visita (removida ou retirada): o técnico é avisado antes de iniciar
    if (!iniciada) { if (!emDia) ids.novas.add(x.prid); }   // novidade em visita já iniciada não muda a visita em andamento: é contada à parte, para o técnico ser avisado
    else if (fechada) { if (!emDia) ids.fech.add(x.prid); }
    else if (revNovaDe(vis)) ids.revs.add(x.prid);
  }
  } finally { if (mudou) { mudou = false; await gravaPreps(); } }   // o que já chegou fica gravado, mesmo se o sinal cair no meio da busca
  // Retirada, só depois de baixar tudo o que o Drive lista: se o sinal cair no meio, nada sai do aparelho, e a busca seguinte retira e avisa.
  for (const [prid, rec] of [...S.preps]) if (!vivas.has(prid) && (rec.origem === 'escritorio' || rec.driveRev)) { // o Drive entregava esta visita e deixou de entregar: retirada pelo escritório, ou já concluída
    const vis = visitaDaPrep(prid);
    const desconhecida = versaoAntes(rec.app, ORIGEM_DESDE);   // guardada por versão que não registrava com certeza de onde veio (a 1.3.0 carimbava como do Drive um arquivo aberto antes)
    const maiorQueAVisita = !!vis && rec.pacote.rev > (vis.pacote.rev || 1);   // a visita foi iniciada com revisão menor que a guardada
    const daConcluida = !!vis && somenteLeitura(vis) && !maiorQueAVisita;      // visita já concluída com esta revisão: a visita preparada dela sai (a revisão mais nova guardada fica, como na exclusão da visita)
    const iniciadaMaior = !!vis && !somenteLeitura(vis) && maiorQueAVisita;     // visita em andamento com revisão nova à espera
    // Sai do aparelho o que o Drive entregou (registrado por esta versão), e a visita preparada de visita já concluída. O que este aparelho abriu de um arquivo, ou guardou em versão anterior,
    // nunca é apagado pela busca: fica guardado, com aviso no cartão e o botão "Remover do aparelho". Nos dois casos o técnico é avisado na mensagem da busca.
    if ((doDrive(rec) && !desconhecida) || daConcluida) { S.preps.delete(prid); if (!vis) ids.retiradas.add(prid); if (iniciadaMaior) ids.emCurso.add(prid); }
    else { rec.origem = 'arquivo'; delete rec.driveRev; rec.retirada = true; if (!vis) ids.ficaram.add(prid); if (iniciadaMaior) ids.emCursoArq.add(prid); }
    mudou = true;
  }
  if (mudou) await gravaPreps();
  return ids;
}
function versaoAntes(a, b) { const p = (x) => String(x || '').split('.').map((k) => parseInt(k, 10) || 0); const A = p(a); const B = p(b); for (let i = 0; i < 3; i += 1) if ((A[i] || 0) !== (B[i] || 0)) return (A[i] || 0) < (B[i] || 0); return false; } // compara os três números da versão
const receptorAntigo = () => { const rv = S.cfg && S.cfg.receptorVersao; return temReceptor() && !!rv && versaoAntes(rv, RECEPTOR_MIN) ? rv : ''; };
const avisoDePreps = (r) => [r.novas === 1 ? 'Chegou 1 visita preparada pelo escritório.' : r.novas ? 'Chegaram ' + r.novas + ' visitas preparadas pelo escritório.' : '',
  r.revs === 1 ? 'O escritório enviou novidade de 1 visita já iniciada neste aparelho: abra a visita para ver.' : r.revs ? 'O escritório enviou novidade de ' + r.revs + ' visitas já iniciadas neste aparelho: abra cada uma para ver.' : '',
  r.fech === 1 ? 'O escritório enviou revisão nova de 1 visita que já foi concluída neste aparelho. A visita concluída não muda: avise o escritório.' : r.fech ? 'O escritório enviou revisão nova de ' + r.fech + ' visitas que já foram concluídas neste aparelho. As visitas concluídas não mudam: avise o escritório.' : '',
  r.menores ? 'Atenção: ' + (r.menores === 1 ? '1 visita preparada chegou' : r.menores + ' visitas preparadas chegaram') + ' em revisão mais antiga do que a que este aparelho já teve. Confirme com o escritório qual revisão vale antes de iniciar.' : '',
  r.retiradas ? (r.retiradas === 1 ? 'O escritório retirou 1 visita preparada que ainda não tinha sido iniciada neste aparelho.' : 'O escritório retirou ' + r.retiradas + ' visitas preparadas que ainda não tinham sido iniciadas neste aparelho.') : '',
  r.ficaram ? 'Atenção: o escritório deixou de entregar pela internet ' + (r.ficaram === 1 ? '1 visita preparada que continua guardada' : r.ficaram + ' visitas preparadas que continuam guardadas') + ' neste aparelho. Confirme com o escritório antes de iniciar.' : '',
  r.emCurso ? 'Atenção: o escritório deixou de entregar pela internet a revisão mais nova de ' + (r.emCurso === 1 ? '1 visita já iniciada' : r.emCurso + ' visitas já iniciadas') + ' neste aparelho. Confirme com o escritório qual revisão vale.' : '',
  r.emCursoArq ? 'Atenção: o escritório deixou de entregar pela internet ' + (r.emCursoArq === 1 ? '1 visita já iniciada neste aparelho. A revisão mais nova dela continua guardada' : r.emCursoArq + ' visitas já iniciadas neste aparelho. A revisão mais nova de cada uma continua guardada') + ': confirme com o escritório qual revisão vale.' : ''].filter(Boolean).join(' ');
const tempoDoAviso = (t) => Math.min(60000, Math.max(7000, Math.round(String(t || '').length * 70)));   // mensagem longa fica mais tempo na tela (cerca de 15 letras por segundo, até 60 s; um toque fecha antes)
function mostraBusca(b, sempre) { // a mensagem da busca: diz o que esta busca e a(s) que ela esperou mudaram (a busca do botão sempre responde)
  if (!sempre && !avisoDePreps(contagens(b.propria))) return;   // a busca automática só fala quando ela mesma achou novidade: não repete a mensagem da busca que esperou (nem a traz de volta depois de o técnico fechá-la)
  const msg = avisoDePreps(contagens(b.soma)) || 'Nenhuma visita preparada nova no escritório.';
  avisar(msg, tempoDoAviso(msg));
}
async function buscaAgora() { // botão "Buscar visitas preparadas"
  if (S.buscandoPrep || !temReceptor()) return;
  S.buscandoPrep = true; S.erroPrep = null; pintar();
  try {
    const pg = await chamar('ping', {}, 30000); S.cfg.receptorVersao = texto(pg.receptor); S.cfg.pingApp = VERSAO;   // a versão do receptor pode ter mudado desde o último contato
    const n = await buscaPreparadas();
    if (typeof pg.prepMarca === 'string') S.cfg.prepMarca = pg.prepMarca; S.cfg.prepApp = VERSAO; S.cfg.prepRv = S.cfg.receptorVersao;
    try { await bd.put('kv', S.cfg, 'cfg'); } catch (e) { falhaDisco(e); }
    mostraBusca(n, true);
  }
  catch (e) {
    const c = e && e.code;
    S.erroPrep = c === 'rede' ? 'Sem conexão agora. As visitas preparadas que já estão neste aparelho continuam disponíveis.'
      : c === 'chave' ? 'A chave deste aparelho foi recusada pelo receptor. Avise o escritório para receber uma nova ativação.'
      : c === 'pedido' ? 'O receptor do escritório ainda não entrega visitas preparadas. Avise o escritório para atualizar o receptor.'
      : 'Não consegui buscar as visitas preparadas agora. Tente de novo em instantes.';
  }
  S.buscandoPrep = false; if (S.tela === 'lista') pintar();
}
function blocoPreparadas() { // na lista: as visitas preparadas que ainda não foram iniciadas neste aparelho
  const livres = [...S.preps.values()].filter((r) => !visitaDaPrep(r.prid)).sort((a, b) => a.pacote.cliente.localeCompare(b.pacote.cliente, 'pt-BR'));
  const out = []; if (livres.length) out.push(h('h3', { id: 'tit-preps', text: 'Visitas preparadas pelo escritório' }));
  for (const rec of livres) {
    const p = rec.pacote; const tp = (S.cfg.roteiro.tipos || []).find((t) => t.id === p.tipo); const proc = p.processo || {};
    const sub = [tp ? tp.nome : 'Vistoria', p.data ? 'prevista para ' + dataBR(p.data) : '', proc.numero ? 'processo ' + proc.numero : ''].filter(Boolean).join(' · ');
    const doEsc = rec.origem === 'escritorio'; const rvA = texto(S.cfg.receptorVersao);
    const velha = prepVelha(rec) || (doEsc && temReceptor() && !!rvA && rec.rv !== 'arquivo' && (rec.rv || '') !== rvA && !rec.driveRev);
    const revMax = revMaxDe(p.prid); const drv = Number(rec.driveRev) || 0;   // conferida por versão anterior do aplicativo, ou entregue por versão do receptor diferente da atual
    const card = h('div', { class: 'card', 'data-prid': p.prid },
      h('div', { class: 'linha' }, h('span', { class: 'cresce forte', style: 'overflow-wrap:anywhere', text: p.cliente }), h('span', { class: 'pill', 'data-s': 'concluida', text: 'Preparada' })),
      h('p', { class: 'small muted', text: sub }),
      h('p', { class: 'small', text: 'Já vem com ' + resumoPrep(p) + '.' }),
      revMax > p.rev ? h('div', { class: 'aviso', 'data-aviso': 'prep-menor', text: 'Atenção: este aparelho já teve a revisão ' + revMax + ' desta visita preparada, e a que está guardada agora é a revisão ' + p.rev + ', mais antiga. Antes de iniciar, confirme com o escritório qual revisão vale.' }) : null,
      rec.retirada ? h('div', { class: 'aviso', 'data-aviso': 'prep-retirada', text: 'Atenção: o escritório deixou de entregar esta visita preparada pela internet. Ela pode ter sido cancelada ou trocada por outra. A revisão ' + p.rev + ' continua guardada neste aparelho: confirme com o escritório antes de iniciar, ou toque em "Remover do aparelho".' }) : null,
      drv && drv < p.rev ? h('p', { class: 'small', 'data-aviso': 'prep-drive-menor', text: 'O escritório está entregando a revisão ' + drv + ' desta visita, mais antiga do que a revisão ' + p.rev + ' guardada neste aparelho. A revisão ' + p.rev + ' foi mantida: confirme com o escritório qual vale.' }) : null,
      velha && !doEsc ? h('p', { class: 'small', 'data-aviso': 'prep-antiga', text: 'Guardada por uma versão anterior do aplicativo. Abra o arquivo de novo, o mesmo que o escritório enviou, para receber as novidades desta versão antes de iniciar.' }) : null,
      velha && doEsc ? h('p', { class: 'small', 'data-aviso': 'prep-antiga', text: (prepVelha(rec) ? 'Guardada por uma versão anterior do aplicativo.' : 'Entregue por uma versão anterior do programa do escritório.') + ' Busque de novo no escritório, com sinal, para receber as novidades desta versão antes de iniciar.' }) : null,
      velha && !doEsc ? h('button', { class: 'btn pri cheio', type: 'button', 'data-acao': 'reabrir-prep', onclick: pedePreparada }, 'Abrir o arquivo de novo') : null,
      velha && doEsc ? h('button', { class: 'btn pri cheio', type: 'button', 'data-acao': 'rebuscar-prep', disabled: S.buscandoPrep, onclick: buscaAgora }, S.buscandoPrep ? 'Buscando…' : 'Buscar a versão atual no escritório') : null,
      velha ? h('button', { class: 'link small', type: 'button', 'data-acao': 'iniciar-prep', onclick: () => iniciaPreparada(p.prid) }, 'Iniciar assim mesmo, sem as novidades')
        : h('button', { class: 'btn pri cheio', type: 'button', 'data-acao': 'iniciar-prep', onclick: () => iniciaPreparada(p.prid) }, 'Iniciar esta visita'));
    if (rec.origem !== 'escritorio') { const b = h('button', { class: 'link small', type: 'button', 'data-acao': 'remover-prep' }, 'Remover do aparelho'); doisToques(b, 'Remover do aparelho', 'Toque de novo para remover esta visita preparada', () => removePrep(p.prid)); card.append(b); }
    out.push(card);
  }
  return out;
}
function blocoPacote(v) { // na visita: de onde veio o que já está preenchido
  const pk = v.pacote; if (!pk) return null; const proc = pk.processo || {}; const linhas = [];
  if (proc.descricao) linhas.push(proc.descricao + (proc.numero ? ', processo ' + proc.numero : '') + '.');
  if (proc.mce) linhas.push('MCE nº ' + proc.mce + (proc.mceData ? ', de ' + dataBR(proc.mceData) : '') + '.');
  if (proc.licenca) linhas.push('Licença nº ' + proc.licenca + '.');
  if (proc.observacao) linhas.push(proc.observacao);
  const prep = v.preparo || {}; const temProc = (prep.conferencia || []).some((g) => g.leitura !== true && g.obrig !== true); const confere = temProc || (prep.exigencias || []).some((a) => texto(a.declarado)); const soLer = (prep.conferencia || []).some((g) => g.leitura === true); const temOb = (prep.conferencia || []).some((g) => g.obrig === true);
  const nova = revNovaDe(v); const avisoRev = []; // o escritório mandou revisão nova depois de a visita começar
  if (nova && !somenteLeitura(v)) {
    const livre = S.vid === v.vid && S.pontosProntos && !temRegistro() && !prepMexida(v); const maior = nova.pacote.rev > (v.pacote.rev || 1);
    const cont = 'a visita continua ' + (maior ? 'com a revisão ' + (v.pacote.rev || 1) : 'como está') + ': avise o escritório e combine com ele o que mudou.';
    const temReg = S.vid === v.vid && S.pontosProntos && temRegistro();
    const fica = temReg ? 'Como já há respostas ou registros nesta visita, ' + cont
      : !v.pacote.prep0 ? 'Esta visita foi iniciada em uma versão anterior do aplicativo, que não guardava como a preparação veio do escritório, e por isso não pode ser atualizada por aqui: ' + cont
      : prepMexida(v) ? 'Como a "Preparação da visita" já foi alterada neste aparelho, ' + cont : 'Por enquanto, ' + cont;
    avisoRev.push(h('div', { class: 'aviso', id: 'aviso-rev-nova', text: (maior ? 'O escritório enviou a revisão ' + nova.pacote.rev + ' desta visita preparada. Esta visita foi iniciada com a revisão ' + (v.pacote.rev || 1) + '. ' : 'Esta visita preparada foi conferida de novo depois de iniciada e agora traz as obrigações dos documentos ou o texto de consulta em áreas próprias. ') + (livre ? 'Como ainda não há nenhuma resposta nem registro, você pode atualizar a visita.' : fica) }));
    if (nova.retirada) avisoRev.push(h('div', { class: 'aviso', id: 'aviso-rev-retirada', text: 'Atenção: o escritório deixou de entregar esta visita preparada pela internet. A revisão ' + nova.pacote.rev + ' continua guardada neste aparelho: confirme com o escritório qual revisão vale antes de atualizar.' }));
    if (livre) { const rot = maior ? 'Atualizar esta visita com a revisão nova' : 'Atualizar esta visita'; const b = h('button', { class: 'btn cheio', type: 'button', id: 'btn-atualiza-rev' }, rot); doisToques(b, rot, 'Toque de novo: os dados preenchidos pelo escritório são trocados pelos novos', () => atualizaDaPrep(v.vid)); avisoRev.push(b); }
  }
  if (!nova && !somenteLeitura(v) && revMaxDe(pk.prid) > (pk.rev || 1)) avisoRev.push(h('div', { class: 'aviso', id: 'aviso-rev-menor', text: 'Atenção: este aparelho já teve a revisão ' + revMaxDe(pk.prid) + ' desta visita preparada, e esta visita foi iniciada com a revisão ' + (pk.rev || 1) + ', mais antiga. Confirme com o escritório qual revisão vale.' }));
  return h('div', { class: 'card', id: 'pacote-card' }, h('h3', { text: 'Visita preparada pelo escritório' }),
    linhas.length ? h('p', { class: 'small', text: linhas.join(' ') }) : null,
    h('p', { class: 'small muted', text: 'O que já consta nos documentos veio preenchido, com a fonte de cada item. ' + (confere ? 'No local, marque cada item do processo como "Confere", "Diverge" ou "Não verificado"' + (temProc ? ' e registre o que existir na empresa e não estiver no processo.' : '.') : 'No local, confira cada ponto e complete o que faltar.') + (temOb ? ' Nas obrigações escritas nos documentos, marque "Cumprida", "Não cumprida" ou "Não verificado".' : '') + (soLer ? ' O texto padrão dos documentos vem só para consulta: não é necessário responder item por item.' : '') }), avisoRev);
}

/* ------------------------------------------------------------------ localização */
let gpsWatch = null;
function ligaGPS() {
  if (!('geolocation' in navigator) || gpsWatch != null) return;
  try {
    gpsWatch = navigator.geolocation.watchPosition((p) => {
      S.gps = { lat: +p.coords.latitude.toFixed(6), lon: +p.coords.longitude.toFixed(6), acc: Math.round(p.coords.accuracy), t: Date.now() }; S.gpsErro = null; pintaGPS();
    }, (e) => { S.gpsErro = e && e.code === 1 ? 'negada' : 'sem'; pintaGPS(); }, { enableHighAccuracy: true, maximumAge: 15000, timeout: 60000 });
  } catch (e) { S.gpsErro = 'sem'; }
}
function desligaGPS() { if (gpsWatch != null) { try { navigator.geolocation.clearWatch(gpsWatch); } catch (e) { /* segue */ } gpsWatch = null; } }
function gpsAgora() { // só vale a posição recente
  if (!S.gps) return null; const idade = Math.round((Date.now() - S.gps.t) / 1000); if (idade > 300) return null;
  return { lat: S.gps.lat, lon: S.gps.lon, acc: S.gps.acc, idade };
}
function textoGPS() {
  if (!('geolocation' in navigator)) return 'Localização: este aparelho não informa a posição.';
  if (S.gpsErro === 'negada') return 'Localização bloqueada para este aplicativo. As fotos ficam só com data e hora.';
  const g = gpsAgora();
  if (g) return 'Localização ligada, com precisão de ' + g.acc + ' m. Fotos e vídeos feitos agora guardam data, hora e posição.';
  return 'Aguardando o sinal de GPS. Enquanto ele não chega, as fotos ficam só com data e hora.';
}
function pintaGPS() { const el = $('gps-linha'); if (el) el.textContent = textoGPS(); }

/* ------------------------------------------------------------------ imagens */
function lerImagem(src) {
  return new Promise((ok, no) => {
    const url = URL.createObjectURL(src); const im = new Image();
    im.onload = () => ok({ im, solta: () => URL.revokeObjectURL(url) });
    im.onerror = () => { URL.revokeObjectURL(url); no(new Error('imagem')); };
    im.src = url;
  });
}
function desenhar(im, lado) {
  const w0 = im.naturalWidth || im.videoWidth || im.width, h0 = im.naturalHeight || im.videoHeight || im.height; const k = Math.min(1, lado / Math.max(w0, h0));
  const c = document.createElement('canvas'); c.width = Math.max(1, Math.round(w0 * k)); c.height = Math.max(1, Math.round(h0 * k));
  c.getContext('2d').drawImage(im, 0, 0, c.width, c.height); return c;
}
const paraBlob = (canvas, q) => new Promise((ok) => canvas.toBlob((b) => ok(b), 'image/jpeg', q));
async function novaFoto(file) { // reduz a 1.600 px e gera a miniatura
  const { im, solta } = await lerImagem(file);
  try {
    const blob = await paraBlob(desenhar(im, 1600), 0.8);
    const mini = desenhar(im, 200).toDataURL('image/jpeg', 0.55);
    if (!blob) throw new Error('blob');
    return { blob, mini };
  } finally { solta(); }
}
function miniDoVideo(blob) { // primeiro quadro de um vídeo vindo da câmera do celular
  return new Promise((ok) => {
    const url = URL.createObjectURL(blob); const v = document.createElement('video'); let feito = false;
    const fim = (r) => { if (feito) return; feito = true; URL.revokeObjectURL(url); ok(r); };
    v.muted = true; v.playsInline = true; v.preload = 'auto';
    v.addEventListener('loadeddata', () => { try { fim({ mini: desenhar(v, 200).toDataURL('image/jpeg', 0.55), dur: isFinite(v.duration) ? v.duration : 0 }); } catch (e) { fim({ mini: '', dur: 0 }); } });
    v.addEventListener('error', () => fim({ mini: '', dur: 0 }));
    setTimeout(() => fim({ mini: '', dur: 0 }), 6000);
    v.src = url;
  });
}

/* ------------------------------------------------------------------ mídias: sempre primeiro no aparelho */
const PREFIXO = { foto: 'f', video: 'v', audio: 'a', doc: 'd' };
function extensao(mime, nome) {
  const m = String(mime || '').toLowerCase();
  if (m.includes('jpeg')) return 'jpg'; if (m.includes('png')) return 'png'; if (m.includes('webp')) return 'webp';
  if (m.includes('pdf')) return 'pdf'; if (m.startsWith('video/mp4')) return 'mp4'; if (m.startsWith('video/webm') || m.includes('matroska')) return 'webm';
  if (m.startsWith('video/quicktime')) return 'mov'; if (m.startsWith('video/3gpp')) return '3gp';
  if (m.startsWith('audio/webm')) return 'weba'; if (m.startsWith('audio/mp4')) return 'm4a'; if (m.startsWith('audio/ogg')) return 'ogg';
  const e = /\.([a-z0-9]{2,5})$/i.exec(nome || ''); return e ? e[1].toLowerCase() : 'bin';
}
async function guardaMidia(alvo, m) { // alvo: { vid, pid, areaId }; m: { tipo, blob, mime, mini, dur, em, nome, semPos, origem, dataFoto }
  const mid = PREFIXO[m.tipo] + Date.now().toString(36) + rand(4);
  const mime = m.mime || m.blob.type || 'application/octet-stream';
  const reg = { mid, vid: alvo.vid, pid: alvo.pid, area: alvo.areaId || '', tipo: m.tipo, blob: m.blob, mime, bytes: m.blob.size, em: m.em || agoraISO(), enviado: 0, arquivo: mid + '.' + extensao(mime, m.nome) };
  const meta = { mid, tipo: m.tipo, t: m.mini || '', em: reg.em, dur: Math.round((m.dur || 0) * 10) / 10, bytes: reg.bytes, mime, arquivo: reg.arquivo, legenda: '', gps: m.semPos ? null : gpsAgora() };   // arquivo da galeria, feito antes ou documento: a posição de agora não é a de onde ele foi feito
  if (m.nome) meta.nome = String(m.nome).slice(0, 120);
  if (m.semPos) meta.semPos = m.semPos; if (m.origem) meta.origem = m.origem; if (m.dataFoto) meta.dataFoto = true;
  try { await bd.put('midia', reg); } catch (e) { falhaDisco(e); throw e; }
  if (S.vid !== alvo.vid) return meta; // a visita foi fechada: o arquivo fica guardado e é religado ao abrir
  if (alvo.pid === '_preparo') { const v = S.visitas.get(alvo.vid); v.preparo.docs = v.preparo.docs || []; v.preparo.docs.push(meta); await salvaVisita(v, true); }
  else { const p = pontoLocal(alvo.pid, alvo.areaId); p.midias.push(meta); await salvaPonto(alvo.pid, true); pintaPonto(alvo.pid); atualizaResumo(); }
  contaPendentes(); agendaSync(1500);
  return meta;
}
async function apagaMidia(pid, mid) {
  const v = S.visitas.get(S.vid); if (!v) return;
  if (pid === '_preparo') { v.preparo.docs = (v.preparo.docs || []).filter((x) => x.mid !== mid); tocar(v); }
  else { const p = S.pontos.get(pid); if (p) { p.midias = (p.midias || []).filter((x) => x.mid !== mid); p.atualizadoEm = agoraISO(); tocar(v); } }
  const p = pid === '_preparo' ? null : S.pontos.get(pid);
  try {
    await tx(['midia', 'pontos', 'visitas'], 'readwrite', (t) => { t.objectStore('midia').delete(mid); if (p) t.objectStore('pontos').put(clone(p)); t.objectStore('visitas').put(clone(v)); return null; });
  } catch (e) { falhaDisco(e); }
  const u = S.urls.get(mid); if (u) { URL.revokeObjectURL(u); S.urls.delete(mid); }
  contaPendentes(); atualizaResumo(); pintaSync();
}
async function urlDaMidia(mid) {
  if (S.urls.has(mid)) return S.urls.get(mid);
  const reg = await bd.get('midia', mid).catch(() => null); if (!reg || !reg.blob) return '';
  const u = URL.createObjectURL(reg.blob); S.urls.set(mid, u); return u;
}
function soltaUrls() { for (const u of S.urls.values()) URL.revokeObjectURL(u); S.urls.clear(); }
async function religaOrfas(vid) { // arquivo gravado sem ter entrado no ponto (aplicativo fechado no meio): volta para o ponto
  let regs; try { regs = await bd.porIndice('midia', 'vid', vid); } catch (e) { return; }
  if (S.vid !== vid) return; const v = S.visitas.get(vid); if (!v) return; let mudou = false;
  for (const r of regs) {
    const lista = r.pid === '_preparo' ? (v.preparo.docs = v.preparo.docs || []) : pontoLocal(r.pid, r.area || r.pid.split('.')[r.pid.startsWith('x.') ? 1 : 0]).midias;
    if (lista.some((x) => x.mid === r.mid)) continue;
    const meta = { mid: r.mid, tipo: r.tipo, t: '', em: r.em, dur: 0, bytes: r.bytes, mime: r.mime, arquivo: r.arquivo, legenda: '', gps: null, recuperada: true };
    if (r.tipo === 'foto' && r.blob) { try { const { im, solta } = await lerImagem(r.blob); try { meta.t = desenhar(im, 200).toDataURL('image/jpeg', 0.55); } finally { solta(); } } catch (e) { /* sem miniatura */ } }
    lista.push(meta); mudou = true;
    if (r.pid === '_preparo') salvaVisita(v, true); else salvaPonto(r.pid, true);
  }
  if (mudou && S.vid === vid && !digitando()) pintar();
}
async function contaPendentes() {
  let regs; try { regs = await bd.porIndice('midia', 'enviado', 0); } catch (e) { return; }
  const m = new Map();
  for (const r of regs) { if (!S.visitas.has(r.vid)) continue; const x = m.get(r.vid) || { n: 0, bytes: 0 }; x.n += 1; x.bytes += r.bytes || 0; m.set(r.vid, x); }
  S.pend = m; pintaSync(); const c = $('envio-card'); if (c && S.vid) { const v = S.visitas.get(S.vid); if (v) c.replaceWith(blocoEnvio(v)); }
}

/* ------------------------------------------------------------------ envio ao receptor */
const URL_RECEPTOR = /^(https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]+\/exec|http:\/\/(localhost|127\.0\.0\.1):\d+\/[A-Za-z0-9_\/-]*)$/;
const temReceptor = () => !!(S.cfg && S.cfg.receptor && URL_RECEPTOR.test(S.cfg.receptor.url || '') && S.cfg.receptor.chave);
const chamar = (acao, dados, prazo) => chamarEm(S.cfg.receptor, acao, dados, prazo);
async function chamarEm(receptor, acao, dados, prazo) {
  const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), prazo || 90000);
  try {
    let r;
    try {
      r = await fetch(receptor.url, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, redirect: 'follow', cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer', signal: ctrl.signal,
        body: JSON.stringify(Object.assign({ acao, chave: receptor.chave, app: VERSAO }, dados || {})) });
    } catch (e) { throw { code: 'rede' }; }
    if (!r.ok) throw { code: 'http', status: r.status };
    let j; try { j = await r.json(); } catch (e) { throw { code: 'resposta' }; }
    if (!j || j.ok !== true) throw { code: (j && j.erro) || 'recusado', detalhe: j && j.detalhe };
    return j;
  } finally { clearTimeout(t); }
}
function blobParaB64(blob) {
  return new Promise((ok, no) => { const fr = new FileReader(); fr.onload = () => { const s = String(fr.result); ok(s.slice(s.indexOf(',') + 1)); }; fr.onerror = () => no(fr.error || new Error('leitura')); fr.readAsDataURL(blob); });
}
function manifestoDe(v, pontos) {
  const out = [];
  for (const d of (v.preparo && v.preparo.docs) || []) out.push({ mid: d.mid, arquivo: d.arquivo, bytes: d.bytes, tipo: 'doc', pid: '_preparo' });
  for (const p of pontos) { if (p.removido) continue; for (const m of p.midias || []) out.push({ mid: m.mid, arquivo: m.arquivo, bytes: m.bytes, tipo: m.tipo, pid: p.pid }); }
  return out;
}
async function pontosDoBanco(vid) { if (S.vid === vid) return [...S.pontos.values()].map(clone); return bd.porIndice('pontos', 'vid', vid); }
const semMini = (lista) => (lista || []).map((m) => { const c = Object.assign({}, m); delete c.t; return c; });
function paraEnvio(v, pontos) { // cópia sem as miniaturas e sem o controle de envio
  const visita = clone(v); delete visita.sync; if (visita.preparo) visita.preparo.docs = semMini(visita.preparo.docs);
  return { visita, pontos: pontos.map((p) => Object.assign({}, p, { midias: semMini(p.midias) }, p.resposta && p.resposta !== 'nv' && texto(p.nota) === NV_AUTO ? { nota: '' } : null)) }; // nota automática esquecida (gravada pela 1.3.1) não vai para o escritório
}
async function enviaVisita(v) {
  await descarregar();
  const rev = v.sync.rev || 0; const pontos = await pontosDoBanco(v.vid);
  const e = paraEnvio(v, pontos);
  await chamar('salvarVisita', { vid: v.vid, rev, visita: e.visita, pontos: e.pontos, manifesto: manifestoDe(v, pontos), roteiro: S.cfg.roteiro.versao });
  v.sync.revEnviada = rev; v.sync.enviadaEm = agoraISO(); await gravaVisitaSemTocar(v);
}
async function marcaEnviada(mid, sim) {
  await tx(['midia'], 'readwrite', (t) => { const st = t.objectStore('midia'); const g = st.get(mid); g.onsuccess = () => { const r = g.result; if (!r) return; r.enviado = sim ? 1 : 0; if (sim) r.enviadoEm = agoraISO(); st.put(r); }; return null; });
}
async function enviaMidia(mid) {
  const reg = await bd.get('midia', mid); if (!reg) return;
  if (!S.visitas.has(reg.vid)) return; // visita excluída neste aparelho
  if (!reg.blob) { await marcaEnviada(mid, true); return; }
  Sync.atual = { mid, feito: 0, total: reg.bytes }; pintaSync();
  const base = { vid: reg.vid, mid, arquivo: reg.arquivo, mime: reg.mime, total: reg.bytes, pid: reg.pid, tipo: reg.tipo };
  if (reg.bytes <= DIRETO_ATE) await chamar('midia', Object.assign({ b64: await blobParaB64(reg.blob) }, base), 180000);
  else {
    let r = await chamar('midiaInicio', base); let pos = r.completo ? reg.bytes : (r.proximo || 0); let reinicios = 0;
    while (pos < reg.bytes) {
      const fim = Math.min(reg.bytes, pos + PARTE);
      try {
        r = await chamar('midiaParte', Object.assign({ inicio: pos, b64: await blobParaB64(reg.blob.slice(pos, fim)) }, base), 240000);
        pos = r.completo ? reg.bytes : (typeof r.proximo === 'number' ? r.proximo : fim);
      } catch (e) {
        if (e && e.code === 'sessao' && reinicios < 2) { reinicios += 1; r = await chamar('midiaInicio', base); pos = r.completo ? reg.bytes : (r.proximo || 0); continue; }
        throw e;
      }
      Sync.atual.feito = pos; pintaSync();
    }
  }
  await marcaEnviada(mid, true);
}
async function confere(v) {
  const pontos = await pontosDoBanco(v.vid);
  let r;
  try { r = await chamar('concluir', { vid: v.vid, rev: v.sync.rev || 0, manifesto: manifestoDe(v, pontos) }, 180000); }
  catch (e) { if (e && e.code === 'revisao') { v.sync.revEnviada = 0; await gravaVisitaSemTocar(v); return false; } throw e; }
  const falta = Array.isArray(r.faltando) ? r.faltando : [];
  if (falta.length) { for (const mid of falta) await marcaEnviada(mid, false); v.sync.semConferir = (v.sync.semConferir || 0) + 1; await gravaVisitaSemTocar(v); return false; }
  v.sync.conferidaEm = agoraISO(); v.sync.semConferir = 0; await gravaVisitaSemTocar(v); return true;
}
async function verificaRoteiro(forcar) { // nome do técnico, roteiro e visitas preparadas vêm do escritório; a troca de roteiro só vale fora de uma visita aberta
  const ult = S.cfg.vistoEm ? Date.parse(S.cfg.vistoEm) : 0;
  if (!forcar && Date.now() - ult < 3600000 && S.cfg.pingApp === VERSAO) return;   // depois de atualizar o aplicativo, o primeiro contato não espera
  const r = await chamar('ping', {}, 30000); const cfg = S.cfg; let novo = null; cfg.pingApp = VERSAO; // falha aqui é de rede ou de chave: vale para o envio todo
  cfg.receptorVersao = texto(r.receptor);
  if (typeof r.prepMarca === 'string' && (forcar || r.prepMarca !== cfg.prepMarca || cfg.prepApp !== VERSAO || (cfg.prepRv || '') !== cfg.receptorVersao)) { // receptor antigo não manda a marca: nada a buscar. Depois de atualizar o aplicativo, busca uma vez
    try { const n = await buscaPreparadas(); cfg.prepMarca = r.prepMarca; cfg.prepApp = VERSAO; cfg.prepRv = cfg.receptorVersao; mostraBusca(n, false); }
    catch (e) { if (e && (e.code === 'rede' || e.code === 'chave')) throw e; }
  }
  if (r.tecnico && texto(r.tecnico.nome)) cfg.tecnico = { id: texto(r.tecnico.id) || cfg.tecnico.id, nome: texto(r.tecnico.nome) };
  if (r.roteiroVersao && r.roteiroVersao !== cfg.roteiro.versao && r.roteiroVersao !== (S.roteiroNovo || {}).versao) {
    try { // roteiro com defeito no escritório não trava o envio das visitas: o aparelho segue com o roteiro que tem
      const x = await chamar('roteiro', {}, 60000);
      if (x.roteiro && !validaAtivacao({ formato: FORMATO, tecnico: cfg.tecnico, roteiro: x.roteiro })) novo = { versao: texto(x.roteiro.versao), tipos: Array.isArray(x.roteiro.tipos) ? x.roteiro.tipos : [], areas: x.roteiro.areas };
    } catch (e) { if (e && (e.code === 'rede' || e.code === 'chave')) throw e; }
  }
  cfg.vistoEm = agoraISO();
  await bd.put('kv', novo ? Object.assign({}, cfg, { roteiro: novo }) : cfg, 'cfg');
  if (novo) { S.roteiroNovo = novo; aplicaRoteiroNovo(); }
}
function aplicaRoteiroNovo() {
  if (!S.roteiroNovo || S.vid) return;
  S.cfg.roteiro = S.roteiroNovo; S.roteiroNovo = null; avisar('Roteiro de vistoria atualizado: ' + S.cfg.roteiro.versao + '.', 6000);
}
const visitaSuja = (v) => (v.sync.rev || 0) > (v.sync.revEnviada || 0);
function agendaSync(ms) { clearTimeout(Sync.t); Sync.t = setTimeout(() => sincronizar(), ms == null ? 0 : ms); }
async function sincronizar(manual) {
  if (Sync.rodando || !S.pronto || !temReceptor()) return;
  if (!manual && navigator.onLine === false) return;
  Sync.rodando = true; Sync.erro = null; pintaSync();
  let trava = null; // mantém a tela acesa durante o envio: com a tela apagada o Android pausa o aplicativo
  try { if (navigator.wakeLock && !document.hidden && totalPendente()) trava = await navigator.wakeLock.request('screen'); } catch (e) { trava = null; }
  try {
    await verificaRoteiro(manual);
    let refazer = false;
    for (let volta = 0; volta < 3; volta += 1) {
      for (const v of [...S.visitas.values()]) if (visitaSuja(v)) await enviaVisita(v);
      const chaves = await bd.chavesPorIndice('midia', 'enviado', 0);
      for (const mid of chaves) { await enviaMidia(mid); await contaPendentes(); }
      refazer = false;
      for (const v of [...S.visitas.values()]) {
        if (v.status !== 'concluida' || v.sync.conferidaEm || visitaSuja(v) || (S.pend.get(v.vid) || {}).n) continue;
        if (!(await confere(v))) refazer = true;
      }
      await contaPendentes();
      if (!refazer) break;
    }
    if (refazer) throw { code: 'conferencia' };
    Sync.falhas = 0;
  } catch (e) {
    Sync.falhas += 1; Sync.erro = (e && e.code) || 'rede';
    if (Sync.erro !== 'chave') agendaSync(Math.min(300000, 15000 * Sync.falhas));
  } finally {
    if (trava) { try { trava.release(); } catch (e) { /* segue */ } }
    Sync.rodando = false; Sync.atual = null; pintaSync();
    if (S.tela === 'lista' || (S.tela === 'visita' && !digitando())) pintar();
  }
}
function totalPendente() { let n = 0; for (const v of S.visitas.values()) if (visitaSuja(v)) n += 1; for (const x of S.pend.values()) n += x.n; return n; }
function textoErroSync() {
  const e = Sync.erro; if (!e) return '';
  return e === 'rede' ? 'Sem conexão com o receptor. O aplicativo tenta de novo sozinho.'
    : e === 'chave' ? 'A chave deste aparelho foi recusada pelo receptor. Avise o escritório para receber uma nova ativação.'
    : e === 'conferencia' ? 'O receptor ainda não confirmou todos os arquivos desta visita. O aplicativo envia de novo sozinho. Se continuar assim, salve a cópia da visita em arquivo e avise o escritório.'
    : e === 'resposta' || e === 'http' ? 'O receptor respondeu de forma inesperada. O aplicativo tenta de novo sozinho. Se continuar, avise o escritório.'
    : 'O receptor recusou o envio (' + e + '). O aplicativo tenta de novo sozinho. Se continuar, avise o escritório.';
}
function pintaSync() {
  const b = $('sync'); if (!b) return;
  if (!S.pronto) { b.dataset.e = 'ok'; b.textContent = 'Abrindo…'; return; }
  if (!S.cfg) { b.dataset.e = 'ok'; b.textContent = 'Não ativado'; return; }
  if (S.erroDisco) { b.dataset.e = 'pend'; b.textContent = 'Erro ao gravar'; return; }
  if (!temReceptor()) { b.dataset.e = 'ok'; b.textContent = 'Salvo no aparelho'; return; }
  const n = totalPendente();
  if (Sync.rodando) { b.dataset.e = 'indo'; b.textContent = 'Enviando' + (n ? ' ' + n : '') + '…'; }
  else if (!n) { b.dataset.e = 'ok'; b.textContent = 'Tudo enviado'; }
  else { b.dataset.e = 'pend'; b.textContent = n + (navigator.onLine === false ? ' aguardando sinal' : ' para enviar'); }
}
$('sync').addEventListener('click', () => {
  if (!S.cfg) return;
  if (S.erroDisco) { descarregar(); avisar('Tentando gravar de novo no aparelho.'); return; }
  if (!temReceptor()) { avisar('Tudo o que você registra fica salvo neste aparelho. O envio ao escritório ainda não foi configurado neste arquivo de ativação.', 7000); return; }
  const n = totalPendente();
  if (Sync.rodando) { avisar('Envio em andamento. Pode continuar usando o aplicativo.'); return; }
  avisar(n ? 'Tentando enviar agora.' : 'Tudo o que você registrou já foi enviado. Conferindo se há novidades do escritório.');
  Sync.falhas = 0; sincronizar(true);
});
window.addEventListener('online', () => { pintaSync(); agendaSync(1000); });
window.addEventListener('offline', pintaSync);
setInterval(() => { if (!document.hidden && totalPendente() && !Sync.rodando && Sync.erro !== 'chave') sincronizar(); }, 60000);

/* ------------------------------------------------------------------ navegação */
function guardaLugar() { bd.put('kv', { vid: S.vid, tela: S.tela, areaId: S.areaId }, 'lugar').catch(() => {}); }
function ir(t, extra) { S.tela = t; Object.assign(S, extra || {}); pintar(); window.scrollTo(0, 0); guardaLugar(); }
function fechaVisita() { desligaGPS(); soltaUrls(); descarregar(); S.vid = null; S.pontos = new Map(); S.pontosProntos = false; S.areaId = null; S.prepAberta = null; aplicaRoteiroNovo(); }
function voltar() {
  if (S.tela === 'area' || S.tela === 'pendencias') ir('visita');
  else if (S.tela === 'visita') { fechaVisita(); ir('lista'); }
  else if (S.tela === 'nova') ir('lista');
}
$('btn-voltar').addEventListener('click', voltar);
async function abrirVisita(vid, destino) {
  const v = S.visitas.get(vid); if (!v) return;
  if (S.vid && S.vid !== vid) fechaVisita();
  S.vid = vid; S.pontos = new Map(); S.pontosProntos = false; S.prepAberta = null;
  ir(destino && destino.tela === 'area' ? 'area' : 'visita', { areaId: (destino && destino.areaId) || null });
  try {
    const ps = await bd.porIndice('pontos', 'vid', vid); if (S.vid !== vid) return;
    for (const p of ps) if (!S.pontos.has(p.pid)) S.pontos.set(p.pid, p);
  } catch (e) { falhaDisco(e); }
  S.pontosProntos = true; if (S.vid === vid) pintar();
  if (v.status === 'campo') ligaGPS();
  religaOrfas(vid);
}

function pintar() {
  const semVolta = S.tela === 'lista' || !S.cfg || !!S.erroFatal;
  $('btn-voltar').hidden = semVolta;
  const v = S.vid ? S.visitas.get(S.vid) : null;
  $('marca').textContent = (!semVolta && S.tela !== 'nova' && v) ? (v.cliente || 'Visita') : 'Vistoria Campo';
  let nodes;
  if (S.erroFatal) nodes = [h('div', { class: 'aviso erro', text: S.erroFatal })];
  else if (!S.pronto) nodes = [h('div', { class: 'vazio' }, h('strong', { text: 'Abrindo o aplicativo…' }), 'Aguarde alguns segundos.')];
  else if (!S.cfg) nodes = telaAtivar();
  else if (S.tela === 'nova') nodes = telaNova();
  else if (S.tela === 'visita' && v) nodes = telaVisita(v);
  else if (S.tela === 'area' && v) nodes = telaArea(v);
  else if (S.tela === 'pendencias' && v) nodes = telaPendencias(v);
  else { S.tela = 'lista'; $('btn-voltar').hidden = true; $('marca').textContent = 'Vistoria Campo'; nodes = telaLista(); }
  const topo = [];
  if (S.novaVersao) topo.push(h('div', { class: 'aviso info' }, 'Há uma versão nova do aplicativo. ', h('button', { class: 'link', type: 'button', id: 'btn-atualizar', onclick: aplicaVersao }, 'Atualizar agora'), ' Seus registros continuam guardados.'));
  if (S.erroDisco && S.cfg) topo.push(h('div', { class: 'aviso erro', text: 'O último registro não foi gravado no aparelho. Verifique se o celular tem espaço livre. O aplicativo tenta gravar de novo sozinho.' }));
  tela.replaceChildren(...topo, ...nodes.flat(3).filter(Boolean));
  pintaSync();
}

/* ------------------------------------------------------------------ ativação */
function validaAtivacao(o) {
  if (!o || typeof o !== 'object' || o.formato !== FORMATO) return 'Este arquivo não é um arquivo de ativação do Vistoria Campo.';
  if (!o.tecnico || !texto(o.tecnico.nome)) return 'O arquivo de ativação está sem o nome do técnico.';
  const r = o.roteiro; if (!r || !Array.isArray(r.areas) || !r.areas.length) return 'O arquivo de ativação está sem o roteiro de vistoria.';
  for (const a of r.areas) { if (!a || !a.id || !a.nome || !Array.isArray(a.pontos)) return 'O roteiro do arquivo de ativação está incompleto.'; for (const p of a.pontos) if (!p || !p.id || !p.t) return 'O roteiro do arquivo de ativação está incompleto.'; }
  if (o.receptor && o.receptor.url && !URL_RECEPTOR.test(o.receptor.url)) return 'O endereço de envio do arquivo de ativação não é válido.';
  return null;
}
async function recebeAtivacao(ev) {
  const f = (ev.target.files || [])[0]; ev.target.value = ''; if (!f) return;
  let o; try { o = JSON.parse(await f.text()); } catch (e) { S.erroAtivacao = 'Não consegui ler o arquivo. Escolha o arquivo de ativação recebido do escritório, sem alterar o conteúdo.'; pintar(); return; }
  const erro = validaAtivacao(o); if (erro) { S.erroAtivacao = erro; pintar(); return; }
  const cfg = { formato: o.formato, tecnico: { id: texto(o.tecnico.id) || 't' + rand(6), nome: texto(o.tecnico.nome) }, receptor: (o.receptor && o.receptor.url && o.receptor.chave) ? { url: o.receptor.url, chave: String(o.receptor.chave) } : null,
    roteiro: { versao: texto(o.roteiro.versao) || 'sem versão', tipos: Array.isArray(o.roteiro.tipos) ? o.roteiro.tipos : [], areas: o.roteiro.areas }, ativadoEm: agoraISO() };
  try { await bd.put('kv', cfg, 'cfg'); } catch (e) { falhaDisco(e); return; }
  const primeira = !S.cfg; S.cfg = cfg; S.erroAtivacao = null; Sync.erro = null; Sync.falhas = 0;
  try { if (navigator.storage && navigator.storage.persist) navigator.storage.persist(); } catch (e) { /* opcional */ }
  avisar(primeira ? 'Aparelho ativado para ' + cfg.tecnico.nome + '.' : 'Arquivo de ativação atualizado.');
  ir('lista'); agendaSync(500);
}
$('in-ativacao').addEventListener('change', recebeAtivacao);
function lerLink() { // o link de ativação traz o endereço do receptor e a chave do técnico, depois do sinal #
  const m = /^#a=([A-Za-z0-9_-]+)$/.exec(location.hash || ''); if (!m) return null;
  try { history.replaceState(null, '', location.pathname + location.search); } catch (e) { /* segue */ }
  try {
    const bin = atob(m[1].replace(/-/g, '+').replace(/_/g, '/')); const o = JSON.parse(new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0))));
    if (o && URL_RECEPTOR.test(o.u || '') && texto(o.k)) return { url: o.u, chave: String(o.k) };
  } catch (e) { /* link quebrado */ }
  return { erro: true };
}
async function ativaPorLink(rec) {
  S.ativando = true; S.erroAtivacao = null; pintar();
  try {
    const r = await chamarEm(rec, 'ativar', {}, 60000);
    const cfg = { formato: FORMATO, tecnico: { id: texto(r.tecnico && r.tecnico.id) || 't' + rand(6), nome: texto(r.tecnico && r.tecnico.nome) }, receptor: rec, roteiro: r.roteiro, ativadoEm: agoraISO() }; // sem "vistoEm": o primeiro envio já busca as visitas preparadas
    const erro = validaAtivacao(cfg); if (erro) throw { code: 'resposta' };
    cfg.roteiro = { versao: texto(cfg.roteiro.versao) || 'sem versão', tipos: Array.isArray(cfg.roteiro.tipos) ? cfg.roteiro.tipos : [], areas: cfg.roteiro.areas };
    await bd.put('kv', cfg, 'cfg');
    S.cfg = cfg; S.linkPendente = null; Sync.erro = null; Sync.falhas = 0;
    try { if (navigator.storage && navigator.storage.persist) navigator.storage.persist(); } catch (e) { /* opcional */ }
    avisar('Aparelho ativado para ' + cfg.tecnico.nome + '.', 6000);
  } catch (e) {
    S.erroAtivacao = e && e.code === 'chave' ? 'Este link de ativação não vale mais. Peça um link novo ao escritório.'
      : e && e.code === 'rede' ? 'Não consegui ativar pelo link. Este primeiro acesso precisa de internet: confira o sinal e abra o link de novo.'
      : 'Não consegui ativar pelo link. Abra o link de novo e, se continuar, avise o escritório.';
  }
  S.ativando = false; pintar(); agendaSync(500);
}
const pedeAtivacao = () => { const i = $('in-ativacao'); i.value = ''; i.click(); };
function blocoInstalar() {
  const instalado = window.matchMedia && window.matchMedia('(display-mode: standalone)').matches;
  if (instalado) return null;
  if (S.instalar) return h('div', { class: 'card' }, h('h3', { text: 'Instalar no celular' }), h('p', { class: 'small muted', text: 'Instalado, o aplicativo ganha um ícone na tela inicial e abre sem internet.' }),
    h('button', { class: 'btn cheio', type: 'button', id: 'btn-instalar', onclick: async () => { const ev = S.instalar; S.instalar = null; try { ev.prompt(); await ev.userChoice; } catch (e) { /* segue */ } pintar(); } }, 'Instalar o aplicativo'));
  return h('p', { class: 'small muted', text: 'Para instalar: abra o menu do Chrome (os três pontos) e toque em "Adicionar à tela inicial" ou "Instalar aplicativo".' });
}
function telaAtivar() {
  if (S.ativando) return [h('div', { class: 'vazio' }, h('strong', { text: 'Ativando este aparelho…' }), 'Buscando o seu nome e o roteiro de vistoria.')];
  return [h('h2', { text: 'Ativar este aparelho' }),
    h('div', { class: 'card' },
      h('p', { text: 'Para começar, abra o link de ativação que você recebeu do escritório ou carregue o arquivo de ativação. Eles trazem o seu nome e o roteiro de vistoria.' }),
      h('button', { class: 'btn pri cheio', type: 'button', id: 'btn-ativar', onclick: pedeAtivacao }, 'Escolher o arquivo de ativação'),
      S.erroAtivacao ? h('div', { class: 'aviso erro', id: 'erro-ativacao', text: S.erroAtivacao }) : null),
    h('p', { class: 'small muted', text: 'Depois de ativado, o aplicativo abre e funciona sem internet. Os registros ficam guardados neste aparelho e são enviados quando houver sinal.' }),
    blocoInstalar(),
    h('p', { class: 'rodape', text: 'Vistoria Campo, versão ' + VERSAO + '.' })];
}

/* ------------------------------------------------------------------ tela: lista */
function estadoDaVisita(v) { return v.status === 'concluida' && v.sync && v.sync.conferidaEm ? 'conferida' : v.status; }
function telaLista() {
  const out = [];
  if (S.linkPendente) out.push(h('div', { class: 'card', id: 'link-pendente' }, h('h3', { text: 'Link de ativação diferente' }),
    h('p', { class: 'small', text: 'O link aberto traz uma ativação diferente da que este aparelho usa hoje. Troque só se o escritório enviou um link novo para você.' }),
    h('div', { class: 'botoes' }, h('button', { class: 'btn', type: 'button', id: 'btn-link-trocar', onclick: () => { const rec = S.linkPendente; S.linkPendente = null; ativaPorLink(rec); } }, 'Trocar a ativação'),
      h('button', { class: 'btn leve', type: 'button', id: 'btn-link-ignorar', onclick: () => { S.linkPendente = null; pintar(); } }, 'Manter como está'))));
  if (S.erroAtivacao) out.push(h('div', { class: 'aviso erro', id: 'erro-ativacao', text: S.erroAtivacao }));
  out.push(h('button', { class: 'btn pri cheio', type: 'button', id: 'btn-nova', onclick: () => { S.nova = null; ir('nova'); } }, 'Nova visita'));
  out.push(h('div', { class: 'botoes' },
    temReceptor() ? h('button', { class: 'btn leve', type: 'button', id: 'btn-buscar-prep', disabled: S.buscandoPrep, onclick: buscaAgora }, S.buscandoPrep ? 'Buscando…' : 'Buscar visitas preparadas') : null,
    h('button', { class: 'btn leve', type: 'button', id: 'btn-abrir-prep', onclick: pedePreparada }, 'Abrir arquivo de visita preparada')));
  if (S.erroPrep) out.push(h('div', { class: 'aviso erro', id: 'erro-prep', text: S.erroPrep }));
  if (receptorAntigo()) out.push(h('div', { class: 'aviso', id: 'aviso-receptor', text: 'O receptor do escritório está na versão ' + receptorAntigo() + ', anterior à que este aplicativo precisa (' + RECEPTOR_MIN + '). As visitas preparadas podem chegar sem as novidades desta versão, e a planilha do escritório pode ficar sem parte dos números da visita. Avise o escritório para atualizar o receptor.' }));
  if (Sync.erro && temReceptor()) out.push(h('div', { class: 'aviso', id: 'erro-sync', text: textoErroSync() }));
  const preps = blocoPreparadas(); out.push(preps);
  const todas = [...S.visitas.values()].sort((a, b) => String(b.data || '').localeCompare(String(a.data || '')) || String(b.criadaEm || '').localeCompare(String(a.criadaEm || '')));
  if (preps.length && todas.length) out.push(h('h3', { text: 'Visitas neste aparelho' }));
  if (!todas.length && !preps.length) out.push(h('div', { class: 'vazio' }, h('strong', { text: 'Nenhuma visita neste aparelho' }), 'Toque em "Nova visita". Você pode criar e preparar a visita antes de sair do escritório.'));
  for (const v of todas) {
    const r = v.resumo || {}; const pct = r.total ? Math.round(100 * (r.resp || 0) / r.total) : 0; const est = estadoDaVisita(v); const pe = S.pend.get(v.vid);
    const tp = tipoDaVisita(v);
    let envio = '';
    if (temReceptor()) envio = est === 'conferida' ? '' : (pe && pe.n) ? ' · ' + pe.n + (pe.n === 1 ? ' arquivo para enviar' : ' arquivos para enviar') : visitaSuja(v) ? ' · alterações para enviar' : '';
    out.push(h('button', { class: 'item', type: 'button', 'data-vid': v.vid, onclick: () => abrirVisita(v.vid) },
      h('span', { class: 'cresce' },
        h('span', { class: 'linha' }, h('span', { class: 'tit cresce', text: v.cliente || 'Sem nome' }), h('span', { class: 'pill', 'data-s': est, text: STATUS[est] || 'Em andamento' })),
        h('span', { class: 'sub small muted', text: 'Visita de ' + dataBR(v.data) + (tp ? ' · ' + tp.nome : '') }),
        h('span', { class: 'prog' }, h('i', { style: 'width:' + pct + '%' })),
        h('span', { class: 'sub cont' }, (r.resp || 0) + ' de ' + (r.total || '–') + ' pontos', r.atencao ? [' · ', h('b', { text: r.atencao + ' de atenção' })] : null, envio),
        revNovaDe(v) && !somenteLeitura(v) ? h('span', { class: 'sub small', 'data-rev-nova': '1', style: 'color:var(--warn)', text: revNovaDe(v).pacote.rev > (v.pacote.rev || 1) ? 'O escritório enviou revisão nova desta visita preparada. Abra para ver.' : 'Esta visita preparada foi conferida de novo e traz novidades. Abra para ver.' }) : null),
      h('span', { class: 'seta', 'aria-hidden': 'true', text: '›' })));
  }
  out.push(blocoInstalar());
  const u = S.uso; const uso = u && u.quota ? 'Espaço usado neste aparelho: ' + tamanho(u.usage || 0) + ' de ' + tamanho(u.quota) + ' disponíveis.' : null;
  out.push(h('p', { class: 'rodape' }, 'Vistoria Campo, versão ' + VERSAO + '. Roteiro: ' + S.cfg.roteiro.versao + '.', h('br'), 'Aparelho ativado para ' + S.cfg.tecnico.nome + '.', uso ? [h('br'), uso] : null),
    h('div', { class: 'botoes' }, h('button', { class: 'btn leve', type: 'button', id: 'btn-reativar', onclick: pedeAtivacao }, 'Trocar o arquivo de ativação'),
      h('button', { class: 'btn leve', type: 'button', id: 'btn-versao', onclick: procuraVersao }, 'Procurar atualização')));
  return out;
}

/* ------------------------------------------------------------------ tela: nova visita */
function seletorTipo(atual, aoEscolher, bloqueado) {
  const tipos = S.cfg.roteiro.tipos || []; if (!tipos.length) return null;
  return h('div', { class: 'campo' }, h('span', { text: 'Tipo de vistoria' }),
    h('div', { class: 'tipos', role: 'group', 'aria-label': 'Tipo de vistoria' }, tipos.map((t) => h('button', { type: 'button', 'data-tipo': t.id, 'aria-pressed': String(atual === t.id), disabled: bloqueado, onclick: () => aoEscolher(t.id) }, h('b', { text: t.nome }), t.dica ? h('span', { text: t.dica }) : null))));
}
function telaNova() {
  const n = S.nova || (S.nova = { tipo: '', cliente: '', data: hoje() });
  const tipos = S.cfg.roteiro.tipos || [];
  const cli = h('input', { type: 'text', id: 'nv-cliente', autocomplete: 'off', placeholder: 'Razão social, como no cartão CNPJ' }); cli.value = n.cliente; cli.addEventListener('input', () => { n.cliente = cli.value; });
  const dt = h('input', { type: 'date', id: 'nv-data' }); dt.value = n.data; dt.addEventListener('input', () => { n.data = dt.value; });
  const erro = h('div', { class: 'aviso erro', id: 'nv-erro', hidden: true });
  const criar = async () => {
    const cliente = texto(cli.value);
    if (tipos.length && !n.tipo) { erro.hidden = false; erro.textContent = 'Escolha o tipo de vistoria.'; return; }
    if (!cliente) { erro.hidden = false; erro.textContent = 'Informe o nome da empresa visitada.'; cli.focus(); return; }
    const data = /^\d{4}-\d{2}-\d{2}$/.test(dt.value) ? dt.value : hoje(); const vid = data.replace(/-/g, '') + '-' + rand(6);
    const v = { vid, tipo: n.tipo || '', cliente, cnpj: '', endereco: '', data, status: 'campo', acompanhante: '', autorizacao: { ok: '', por: '' }, observacoes: '',
      tecnico: clone(S.cfg.tecnico), roteiro: S.cfg.roteiro.versao, criadaEm: agoraISO(), atualizadaEm: agoraISO(),
      preparo: { licenca: { numero: '', validade: '' }, cadris: [], exigencias: [], anteriores: [], pedir: [], docs: [], semArea: {} },
      resumo: { total: 0, resp: 0, atencao: 0, fotos: 0, videos: 0, audios: 0 }, sync: { rev: 0, revEnviada: 0 } };
    S.visitas.set(vid, v); S.nova = null;
    await salvaVisita(v, true); abrirVisita(vid); agendaSync(2000);
  };
  return [h('h2', { text: 'Nova visita' }),
    h('div', { class: 'card' },
      seletorTipo(n.tipo, (id) => { n.tipo = id; pintar(); }),
      h('label', { class: 'campo' }, 'Empresa visitada', cli),
      h('label', { class: 'campo' }, 'Data da visita', dt),
      erro,
      h('button', { class: 'btn pri cheio', type: 'button', id: 'nv-criar', onclick: criar }, 'Criar a visita')),
    h('p', { class: 'small muted', text: 'A visita fica guardada neste aparelho. Você pode criar e preparar com antecedência e fazer a vistoria sem sinal.' })];
}

/* ------------------------------------------------------------------ tela: visita */
function campoTexto(id, rotulo, valor, aoMudar, opts) {
  const o = opts || {}; const el = o.area ? h('textarea', { id, rows: o.rows || 3 }) : h('input', { type: o.tipo || 'text', id, autocomplete: 'off' });
  el.value = valor || ''; if (o.placeholder) el.placeholder = o.placeholder; if (o.bloqueado) el.disabled = true; if (o.modo) el.setAttribute('inputmode', o.modo);
  el.addEventListener('input', () => aoMudar(el.value, el));
  return h('label', { class: 'campo' }, rotulo, o.dica ? h('span', { class: 'dica', text: o.dica }) : null, el, o.depois || null);
}
function cnpjValido(s) {
  const d = String(s || '').replace(/\D/g, ''); if (d.length !== 14 || /^(\d)\1{13}$/.test(d)) return false;
  const dv = (n) => { let soma = 0, peso = n - 7; for (let i = 0; i < n; i += 1) { soma += +d[i] * peso; peso -= 1; if (peso < 2) peso = 9; } const r = soma % 11; return r < 2 ? 0 : 11 - r; };
  return dv(12) === +d[12] && dv(13) === +d[13];
}
function notaCnpj(s) { const d = String(s || '').replace(/\D/g, ''); if (!d) return ''; if (d.length < 14) return 'CNPJ incompleto: faltam ' + (14 - d.length) + ' dígitos.'; return cnpjValido(d) ? 'CNPJ conferido pelos dígitos verificadores.' : 'CNPJ não confere com os dígitos verificadores. Confira o número.'; }
function notaValidade(s, base) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s || '')) return '';
  const dias = Math.round((new Date(s + 'T12:00:00') - new Date((base || hoje()) + 'T12:00:00')) / 86400000);
  return dias < 0 ? 'Vencido há ' + (-dias) + (dias === -1 ? ' dia' : ' dias') + ' na data da visita.' : dias === 0 ? 'Vence no dia da visita.' : 'Vence em ' + dias + (dias === 1 ? ' dia' : ' dias') + ' contados da data da visita.';
}
function listaEditavel(prep, chave, ro, salva, cfg) { // lista de linhas de texto (pendências, exigências, documentos a pedir)
  const arr = Array.isArray(prep[chave]) ? prep[chave] : (prep[chave] = []);
  const box = h('div', { class: 'pilha', id: 'lista-' + chave });
  const pinta = () => {
    box.replaceChildren(...arr.map((a, i) => {
      // o que veio do escritório aparece como texto, com a fonte, e não pode ser alterado nem removido em campo
      if (a.e) return h('div', { class: 'veio', 'data-veio': a.id }, h('p', { text: a.texto }), texto(a.declarado) ? h('p', { class: 'small muted', text: 'Declarado no processo: ' + a.declarado }) : null, a.fonte ? h('p', { class: 'fonte', text: 'Fonte: ' + a.fonte }) : null);
      const inp = h('input', { type: 'text', id: chave + '-' + a.id, 'aria-label': cfg.rotulo + ' ' + (i + 1), disabled: ro, placeholder: cfg.placeholder }); inp.value = a.texto || '';
      inp.addEventListener('input', () => { a.texto = inp.value; salva(); });
      return h('div', { class: 'linha' }, h('div', { class: 'cresce' }, inp), ro ? null : h('button', { class: 'btn leve', type: 'button', 'aria-label': 'Remover ' + cfg.rotulo.toLowerCase() + ' ' + (i + 1), onclick: () => { arr.splice(i, 1); salva(true); pinta(); } }, 'Remover'));
    }), ...(arr.length ? [] : [h('p', { class: 'small muted', text: cfg.vazio })]));
  };
  pinta();
  return h('div', { class: 'sub-bloco' }, h('div', { class: 'campo' }, h('span', { text: cfg.titulo }), h('span', { class: 'dica', text: cfg.dica })), box,
    ro ? null : h('button', { class: 'btn leve', type: 'button', id: 'btn-add-' + chave, onclick: () => { arr.push({ id: chave[0] + rand(5), texto: '' }); salva(true); pinta(); const ult = box.querySelectorAll('input'); if (ult.length) ult[ult.length - 1].focus(); } }, cfg.botao));
}
function blocoPreparo(v, ro) {
  const prep = v.preparo; prep.licenca = prep.licenca || { numero: '', validade: '' }; prep.cadris = prep.cadris || []; prep.docs = prep.docs || []; prep.semArea = prep.semArea || {};
  const salva = (estrutura) => {
    salvaVisita(v, !!estrutura); atualizaResumo();
    const lista = $('roteiro-lista'); if (lista && S.pontosProntos) lista.replaceChildren(...itensDoRoteiro(v));
  };
  const nCnpj = h('span', { class: 'dica', id: 'nota-cnpj', text: notaCnpj(v.cnpj) });
  const nVal = h('span', { class: 'dica', id: 'nota-validade', text: notaValidade(prep.licenca.validade, v.data) });
  // CADRIs
  const cadBox = h('div', { class: 'pilha', id: 'lista-cadris' });
  const pintaCad = () => {
    cadBox.replaceChildren(...prep.cadris.map((c, i) => {
      const nv = h('span', { class: 'dica', text: notaValidade(c.validade, v.data) });
      const fixo = ro || !!c.e; // CADRI que veio do escritório não é alterado em campo
      return h('div', { class: 'sub-bloco' },
        campoTexto('cad-n-' + c.id, 'CADRI ' + (i + 1) + ': número', c.numero, (x) => { c.numero = x; salva(); }, { bloqueado: fixo }),
        campoTexto('cad-r-' + c.id, 'Resíduo e destino', c.residuo, (x) => { c.residuo = x; salva(); }, { bloqueado: fixo, placeholder: 'Qual resíduo e para qual empresa' }),
        campoTexto('cad-v-' + c.id, 'Validade', c.validade, (x) => { c.validade = x; nv.textContent = notaValidade(x, v.data); salva(); }, { bloqueado: fixo, tipo: 'date', depois: nv }),
        fixo ? null : h('button', { class: 'btn leve', type: 'button', onclick: () => { prep.cadris.splice(i, 1); salva(true); pintaCad(); } }, 'Remover este CADRI'));
    }), ...(prep.cadris.length ? [] : [h('p', { class: 'small muted', text: 'Nenhum CADRI cadastrado.' })]));
  };
  pintaCad();
  // documentos anexados
  const docBox = h('div', { class: 'pilha', id: 'lista-docs' });
  const pintaDocs = () => {
    docBox.replaceChildren(...prep.docs.map((d) => h('div', { class: 'linha' },
      h('button', { class: 'link cresce', type: 'button', onclick: () => abrirMidia('_preparo', d.mid, ro) }, (d.nome || d.arquivo) + ' (' + tamanho(d.bytes) + ')'))),
      ...(prep.docs.length ? [] : [h('p', { class: 'small muted', text: 'Nenhum documento anexado.' })]));
  };
  pintaDocs();
  const aberto = S.prepAberta == null ? false : S.prepAberta;
  const det = h('details', { class: 'card', id: 'det-prep', open: aberto },
    h('summary', { text: 'Preparação da visita' }), h('div', { class: 'pilha' },
      h('p', { class: 'small muted', text: v.pacote ? 'Esta visita veio preparada pelo escritório. O que veio dos documentos aparece com a fonte e não pode ser apagado aqui. Você pode acrescentar o que faltar.' : 'Preencha antes de sair do escritório. O que for cadastrado aqui já entra no roteiro: a visita fica mais curta e nada depende da memória.' }),
      seletorTipo(v.tipo, (id) => { v.tipo = id; salva(true); S.prepAberta = true; pintar(); }, ro),
      campoTexto('prep-cnpj', 'CNPJ', v.cnpj, (x) => { v.cnpj = x; nCnpj.textContent = notaCnpj(x); salva(); }, { bloqueado: ro, modo: 'numeric', depois: nCnpj }),
      campoTexto('prep-end', 'Endereço da unidade visitada', v.endereco, (x) => { v.endereco = x; salva(); }, { bloqueado: ro }),
      h('div', { class: 'sub-bloco' },
        campoTexto('prep-lic-n', 'Licença de operação: número', prep.licenca.numero, (x) => { prep.licenca.numero = x; salva(); }, { bloqueado: ro }),
        campoTexto('prep-lic-v', 'Validade da licença', prep.licenca.validade, (x) => { prep.licenca.validade = x; nVal.textContent = notaValidade(x, v.data); salva(); }, { bloqueado: ro, tipo: 'date', depois: nVal })),
      h('div', { class: 'sub-bloco' }, h('div', { class: 'campo' }, h('span', { text: 'CADRIs' }), h('span', { class: 'dica', text: 'Número, resíduo, destino e validade de cada certificado vigente.' })), cadBox,
        ro ? null : h('button', { class: 'btn leve', type: 'button', id: 'btn-add-cadri', onclick: () => { prep.cadris.push({ id: 'c' + rand(5), numero: '', residuo: '', validade: '' }); salva(true); pintaCad(); } }, 'Adicionar CADRI')),
      listaEditavel(prep, 'exigencias', ro, salva, { titulo: 'Exigências técnicas da licença', dica: 'Uma exigência por linha. Cada linha vira um ponto a conferir no local, com evidência.', rotulo: 'Exigência', placeholder: 'Texto da exigência, como está na licença', vazio: 'Nenhuma exigência cadastrada.', botao: 'Adicionar exigência' }),
      listaEditavel(prep, 'anteriores', ro, salva, { titulo: 'Pendências do último relatório', dica: 'Cada linha vira um ponto a reverificar na visita.', rotulo: 'Pendência', placeholder: 'O que foi apontado e onde', vazio: 'Nenhuma pendência cadastrada.', botao: 'Adicionar pendência' }),
      listaEditavel(prep, 'pedir', ro, salva, { titulo: 'Documentos a pedir no local', dica: 'Aparecem como lista de conferência na área de documentos do roteiro.', rotulo: 'Documento', placeholder: 'Qual documento pedir', vazio: 'Nenhum documento listado.', botao: 'Adicionar documento' }),
      h('div', { class: 'sub-bloco' }, h('div', { class: 'campo' }, h('span', { text: 'Documentos recebidos (PDF ou foto)' }), h('span', { class: 'dica', text: 'Licenças, CADRIs e documentos do processo. Seguem para o escritório junto com a visita.' })), docBox,
        ro ? null : h('button', { class: 'btn leve', type: 'button', id: 'btn-add-doc', onclick: () => { alvoArquivo = { vid: v.vid, pid: '_preparo', areaId: '' }; const i = $('in-doc'); i.value = ''; i.click(); } }, 'Anexar documento'))));
  det.addEventListener('toggle', () => { S.prepAberta = det.open; });
  det.pintaDocs = pintaDocs;
  return det;
}
function itensDoRoteiro(v) { // com conferência do processo, o roteiro ganha dois títulos: o que vem dos documentos e as áreas da empresa
  const areas = areasDaVisita(v); const temCf = areas.some((a) => a.dinamica === 'conferencia'); const out = []; let fase = '';
  for (const ar of areas) {
    const f = ar.leitura ? 'lei' : ar.obrig ? 'ob' : ar.dinamica === 'conferencia' ? 'cf' : ar.dinamica ? 'din' : 'fix';
    if (temCf && f !== fase) { fase = f; if (f === 'cf') out.push(h('p', { class: 'sec', text: 'Conferência do processo' })); else if (f === 'ob') out.push(h('p', { class: 'sec', id: 'sec-obrig', text: 'Obrigações dos documentos, para verificar' })); else if (f === 'lei') out.push(h('p', { class: 'sec', id: 'sec-leitura', text: 'Texto dos documentos, para consulta' })); else if (f === 'fix') out.push(h('p', { class: 'sec', text: 'Áreas da empresa' })); }
    out.push(itemArea(v, ar));
  }
  return out;
}
function itemArea(v, ar) {
  const defs = pontosDaArea(v, ar); let resp = 0, at = 0;
  for (const d of defs) { const p = S.pontos.get(d.pid); if (p && p.resposta) resp += 1; if (p && p.resposta === 'atencao') at += 1; }
  if (ar.leitura) return h('button', { class: 'item', type: 'button', 'data-area': ar.id, 'data-leitura': '1', onclick: () => ir('area', { areaId: ar.id }) }, // nada a responder: mostra só quantos itens há para ler
    h('span', { class: 'cresce' }, h('span', { class: 'tit', text: ar.nome })),
    h('span', { class: 'cont' }, ar.textos.length + ' para ler', at ? [' · ', h('b', { text: at + ' at.' })] : null),
    h('span', { class: 'seta', 'aria-hidden': 'true', text: '›' }));
  return h('button', { class: 'item', type: 'button', 'data-area': ar.id, onclick: () => ir('area', { areaId: ar.id }) },
    h('span', { class: 'cresce' }, h('span', { class: 'tit', text: ar.nome }),
      h('span', { class: 'prog' }, h('i', { style: 'width:' + (defs.length ? Math.round(100 * resp / defs.length) : 0) + '%' }))),
    h('span', { class: 'cont' }, defs.length ? resp + '/' + defs.length : 'sem itens', at ? [' · ', h('b', { text: at + ' at.' })] : null),
    h('span', { class: 'seta', 'aria-hidden': 'true', text: '›' }));
}
function blocoEnvio(v) {
  const est = estadoDaVisita(v); const pe = S.pend.get(v.vid) || { n: 0, bytes: 0 }; const box = h('div', { class: 'card', id: 'envio-card' });
  box.append(h('h3', { text: 'Envio ao escritório' }));
  if (!temReceptor()) { box.append(h('p', { class: 'small muted', text: 'O envio ao escritório ainda não foi configurado neste aparelho. Tudo fica guardado aqui. Para entregar a visita, use "Salvar cópia da visita em arquivo".' })); return box; }
  if (est !== 'conferida' && (v.sync.semConferir || 0) >= 2) box.append(h('div', { class: 'aviso', id: 'aviso-conferencia', text: 'O receptor ainda não confirmou todos os arquivos desta visita. O aplicativo continua tentando. Por segurança, salve também a cópia da visita em arquivo.' }));
  if (est === 'conferida') box.append(h('div', { class: 'aviso bom', text: 'Visita enviada e conferida no Drive em ' + horaBR(v.sync.conferidaEm) + '. Todos os arquivos chegaram.' }));
  else {
    const partes = [];
    if (visitaSuja(v)) partes.push('respostas com alterações para enviar');
    if (pe.n) partes.push(pe.n + (pe.n === 1 ? ' arquivo' : ' arquivos') + ' para enviar (' + tamanho(pe.bytes) + ')');
    if (!partes.length) partes.push(v.status === 'concluida' ? 'tudo enviado, aguardando a conferência do receptor' : 'tudo o que foi registrado até agora já foi enviado');
    box.append(h('p', { class: 'small', text: partes.join('; ').replace(/^./, (c) => c.toUpperCase()) + '.' }));
    if (Sync.erro) box.append(h('div', { class: 'aviso', text: textoErroSync() }));
    if (v.status !== 'concluida') box.append(h('p', { class: 'small muted', text: 'O envio acontece sozinho quando há sinal, mesmo com a visita em andamento. A conferência final é feita depois que você concluir a visita.' }));
    box.append(h('button', { class: 'btn leve', type: 'button', id: 'btn-enviar-agora', disabled: Sync.rodando, onclick: () => { Sync.falhas = 0; sincronizar(true); avisar('Tentando enviar agora.'); } }, Sync.rodando ? 'Enviando…' : 'Enviar agora'));
  }
  return box;
}
function telaVisita(v) {
  const ro = somenteLeitura(v); const out = []; const est = estadoDaVisita(v); const tp = tipoDaVisita(v);
  const titulo = h('h2', { class: 'cresce', text: v.cliente || 'Visita' });
  out.push(h('div', { class: 'linha' }, titulo, h('span', { class: 'pill', 'data-s': est, text: STATUS[est] || 'Em andamento' })));
  out.push(h('p', { class: 'small muted', text: 'Visita de ' + dataBR(v.data) + (tp ? ' · ' + tp.nome : '') + ' · registrada por ' + ((v.tecnico && v.tecnico.nome) || 'técnico') + '.' }));
  if (v.status === 'concluida') out.push(blocoEnvio(v));
  out.push(blocoPacote(v));
  out.push(blocoPreparo(v, ro));

  const aut = v.autorizacao || (v.autorizacao = { ok: '', por: '' });
  out.push(h('div', { class: 'card' },
    campoTexto('v-cliente', 'Empresa visitada', v.cliente, (x) => { mudaVisita({ cliente: x }); titulo.textContent = x || 'Visita'; $('marca').textContent = x || 'Visita'; }, { bloqueado: ro }),
    campoTexto('v-data', 'Data da visita', v.data, (x) => { if (/^\d{4}-\d{2}-\d{2}$/.test(x)) mudaVisita({ data: x }); }, { bloqueado: ro, tipo: 'date' }),
    campoTexto('v-acomp', 'Quem acompanhou a visita', v.acompanhante, (x) => mudaVisita({ acompanhante: x }), { bloqueado: ro, placeholder: 'Nome e cargo' }),
    ro ? null : h('button', { class: 'btn leve', type: 'button', id: 'btn-ninguem', onclick: () => { mudaVisita({ acompanhante: 'Ninguém acompanhou. O acesso às áreas foi liberado pela empresa.' }, true); pintar(); } }, 'Ninguém acompanhou'),
    h('div', { class: 'campo' }, h('span', { text: 'A empresa autorizou fotos e vídeos nesta visita?' }),
      h('div', { class: 'sn', role: 'group', 'aria-label': 'Autorização para fotos e vídeos' }, ['Sim', 'Não'].map((o) => h('button', { type: 'button', 'data-aut': o, 'aria-pressed': String(aut.ok === o), disabled: ro, onclick: () => { aut.ok = aut.ok === o ? '' : o; mudaVisita({ autorizacao: aut }, true); pintar(); } }, o)))),
    aut.ok === 'Sim' ? campoTexto('v-aut-por', 'Quem autorizou', aut.por, (x) => { aut.por = x; mudaVisita({ autorizacao: aut }); }, { bloqueado: ro, placeholder: 'Nome e cargo' }) : null,
    aut.ok === 'Não' ? h('div', { class: 'aviso', text: 'Sem autorização, não registre fotos nem vídeos. Descreva os pontos por escrito.' }) : null,
    campoTexto('v-obs', 'Observações gerais', v.observacoes, (x) => mudaVisita({ observacoes: x }), { area: true, rows: 2, bloqueado: ro, dica: 'Áreas que não foi possível visitar, setores parados, mudanças na empresa.' })));

  if (!ro) out.push(h('p', { class: 'small muted', id: 'gps-linha', text: textoGPS() }));
  if (!S.pontosProntos) out.push(h('div', { class: 'vazio', text: 'Carregando o roteiro…' }));
  else {
    out.push(h('h3', { text: 'Roteiro da vistoria' }));
    out.push(h('div', { class: 'pilha', id: 'roteiro-lista' }, itensDoRoteiro(v)));
    const fora = Object.keys((v.preparo && v.preparo.semArea) || {}).filter((id) => v.preparo.semArea[id]);
    if (fora.length) out.push(h('div', { class: 'card', id: 'areas-fora' }, h('h3', { text: 'Áreas que não existem nesta empresa' }),
      fora.map((id) => { const ar = S.cfg.roteiro.areas.find((a) => a.id === id); return h('div', { class: 'linha' }, h('span', { class: 'cresce', text: ar ? ar.nome : id }), ro ? null : h('button', { class: 'btn leve', type: 'button', onclick: () => { delete v.preparo.semArea[id]; salvaVisita(v, true); atualizaResumo(); pintar(); } }, 'Devolver ao roteiro')); })));
  }
  if (v.status === 'campo') out.push(h('button', { class: 'btn pri cheio', type: 'button', id: 'btn-pend', disabled: !S.pontosProntos, onclick: () => ir('pendencias') }, 'Conferir pendências e concluir'));
  if (v.status === 'campo') out.push(blocoEnvio(v));
  if (v.status === 'concluida') out.push(h('button', { class: 'btn leve', type: 'button', id: 'btn-reabrir', onclick: () => { v.status = 'campo'; salvaVisita(v, true); ligaGPS(); pintar(); } }, 'Reabrir para completar'));
  out.push(blocoCopia(v));
  out.push(blocoExcluir(v));
  return out;
}
function blocoExcluir(v) {
  const conferida = estadoDaVisita(v) === 'conferida';
  const b = h('button', { class: 'btn perigo leve', type: 'button', id: 'btn-excluir' }, 'Excluir esta visita do aparelho');
  doisToques(b, 'Excluir esta visita do aparelho', 'Toque de novo para confirmar a exclusão', async () => {
    b.disabled = true; const vid = v.vid;
    try {
      await descarregar();
      await tx(['visitas', 'pontos', 'midia'], 'readwrite', (t) => {
        t.objectStore('visitas').delete(vid);
        for (const s of ['pontos', 'midia']) { const c = t.objectStore(s).index('vid').openKeyCursor(IDBKeyRange.only(vid)); c.onsuccess = () => { const cur = c.result; if (cur) { t.objectStore(s).delete(cur.primaryKey); cur.continue(); } }; }
        return null;
      });
      S.visitas.delete(vid);
      const recP = v.pacote && v.pacote.prid ? S.preps.get(v.pacote.prid) : null;   // visita já concluída: a visita preparada que a originou não volta à lista como "Preparada" (a revisão mais nova, se houver, fica)
      if (recP && somenteLeitura(v) && !(recP.pacote.rev > (v.pacote.rev || 1))) { S.preps.delete(v.pacote.prid); await gravaPreps(); }
      fechaVisita(); contaPendentes(); avisar('Visita excluída deste aparelho.'); ir('lista');
    } catch (e) { b.disabled = false; falhaDisco(e); }
  });
  return h('div', { class: 'card' }, b, h('p', { class: 'small muted', text: conferida ? 'A visita já está no Drive da empresa. Excluir libera o espaço deste aparelho.' : 'Atenção: esta visita ainda não foi enviada e conferida. Excluir apaga os registros, as fotos e os vídeos deste aparelho, sem volta.' }));
}

/* ------------------------------------------------------------------ tela: área */
function telaArea(v) {
  const areas = areasDaVisita(v); const i = areas.findIndex((a) => a.id === S.areaId); const ar = areas[i];
  if (!ar) { S.tela = 'visita'; return telaVisita(v); }
  const ro = somenteLeitura(v); const defs = pontosDaArea(v, ar);
  const out = [h('p', { class: 'small muted', text: 'Área ' + (i + 1) + ' de ' + areas.length }), h('h2', { text: ar.nome }), h('p', { class: 'small muted', text: ar.leitura ? 'Para consulta. Nenhuma resposta é pedida nesta área.' : 'Registros a fazer: ' + ar.foto })];
  if (ar.leitura) out.push(h('p', { class: 'small', id: 'lei-ajuda', text: 'Este é o texto padrão do documento, para consulta: não é necessário responder item por item. Se algo no local contrariar um destes itens, registre no botão do fim da tela.' + (ar.fonte ? ' Fonte: ' + ar.fonte + '.' : '') }));
  else if (ar.dinamica === 'conferencia') out.push(h('p', { class: 'small', id: 'cf-ajuda', text: (ar.obrig ? 'Cada item abaixo é uma obrigação escrita no documento. Verifique se ela está sendo cumprida: marque "Cumprida" quando estiver e "Não cumprida" quando não estiver. Em uma proibição, "Cumprida" quer dizer que o que é proibido não acontece.' : 'Cada item abaixo foi declarado no processo. Compare com o que você vê no local e marque "Confere" ou "Diverge".') + (ar.fonte ? ' Fonte: ' + ar.fonte + '.' : '') }));
  if (!S.pontosProntos) { out.push(h('div', { class: 'vazio', text: 'Carregando…' })); return out; }
  if (ar.dinamica && !ar.leitura && !defs.length) out.push(h('div', { class: 'vazio' }, h('strong', { text: 'Nenhum item cadastrado' }), ar.dinamica === 'exigencias' ? 'Volte e cadastre as exigências técnicas da licença em "Preparação da visita".' : 'Volte e cadastre em "Preparação da visita" o que foi apontado no último relatório. Se esta é a primeira visita, siga para a próxima área.'));
  if (ar.id === 'docs' && ((v.preparo && v.preparo.pedir) || []).filter(valido).length) {
    out.push(h('div', { class: 'card', id: 'pedir-card' }, h('h3', { text: 'Documentos a pedir' }),
      v.preparo.pedir.filter(valido).map((d) => { const cb = h('input', { type: 'checkbox', disabled: ro, checked: !!d.ok }); cb.addEventListener('change', () => { d.ok = cb.checked; salvaVisita(v, true); }); return h('label', { class: 'marcar' }, cb, h('span', { text: d.texto })); })));
  }
  if (ar.leitura) for (const x of ar.textos) out.push(h('section', { class: 'card', 'data-lei': x.id }, h('p', { text: x.t }), x.d ? h('p', { class: 'small muted', text: x.d }) : null, x.fonte && x.fonte !== ar.fonte ? h('p', { class: 'fonte', text: 'Fonte: ' + x.fonte }) : null));
  for (const d of defs) out.push(cartaoPonto(v, ar, d, ro));
  if (!ro && !ar.dinamica) out.push(h('button', { class: 'btn cheio', type: 'button', id: 'btn-outro', onclick: () => {
    const pid = 'x.' + ar.id + '.' + rand(6); const p = pontoLocal(pid, ar.id); p.extra = true; p.titulo = ''; p.resposta = 'atencao'; p.criadoEm = agoraISO();
    salvaPonto(pid, true); atualizaResumo(); pintar(); const el = $('tit-' + pid); if (el) el.focus();
  } }, 'Registrar outro achado nesta área'));
  if (!ro && (ar.leitura || ar.obrig)) out.push(h('button', { class: 'btn cheio', type: 'button', id: 'btn-contra', onclick: () => { // o que se vê no local e contraria o texto do documento
    const pid = 'x.' + ar.id + '.' + rand(6); const p = pontoLocal(pid, ar.id); p.extra = true; p.contra = true; p.titulo = ''; p.resposta = 'atencao'; p.criadoEm = agoraISO();
    salvaPonto(pid, true); atualizaResumo(); pintar(); const el = $('tit-' + pid); if (el) el.focus();
  } }, ar.obrig ? 'Registrar outra situação que contraria este documento' : 'Registrar situação que contraria este texto'));
  if (!ro && ar.dinamica === 'conferencia' && !ar.leitura && !ar.obrig) out.push(h('button', { class: 'btn cheio', type: 'button', id: 'btn-fora', onclick: () => { // o que existe na empresa e não foi declarado
    const pid = 'x.' + ar.id + '.' + rand(6); const p = pontoLocal(pid, ar.id); p.extra = true; p.fora = true; p.titulo = ''; p.resposta = 'atencao'; p.criadoEm = agoraISO();
    salvaPonto(pid, true); atualizaResumo(); pintar(); const el = $('tit-' + pid); if (el) el.focus();
  } }, 'Registrar item que existe na empresa e não está no processo'));
  if (!ro && !ar.dinamica) {
    const b = h('button', { class: 'link small', type: 'button', id: 'btn-sem-area' }, 'Esta área não existe nesta empresa');
    doisToques(b, 'Esta área não existe nesta empresa', 'Toque de novo para tirar a área do roteiro desta visita', () => { v.preparo.semArea = v.preparo.semArea || {}; v.preparo.semArea[ar.id] = true; salvaVisita(v, true); atualizaResumo(); ir('visita'); });
    out.push(b);
  }
  const prox = areas[i + 1];
  out.push(h('div', { class: 'botoes' }, h('button', { class: 'btn', type: 'button', id: 'btn-roteiro', onclick: voltar }, 'Voltar ao roteiro'), prox ? h('button', { class: 'btn pri', type: 'button', id: 'btn-prox', onclick: () => ir('area', { areaId: prox.id }) }, 'Próxima área') : null));
  return out;
}
function pintaPonto(pid) {
  if (S.tela !== 'area') return; const v = S.visitas.get(S.vid); if (!v) return;
  const ar = areasDaVisita(v).find((a) => a.id === S.areaId); if (!ar) return;
  const d = pontosDaArea(v, ar).find((x) => x.pid === pid); const velho = $('p-' + pid);
  if (!d) { if (velho) velho.remove(); return; }
  if (velho) velho.replaceWith(cartaoPonto(v, ar, d, somenteLeitura(v)));
}
function miniatura(pid, m, i, ro) {
  const b = h('button', { class: 'foto', type: 'button', 'data-mid': m.mid, 'data-tipo': m.tipo, 'aria-label': 'Abrir ' + (m.tipo === 'foto' ? 'a foto ' : m.tipo === 'video' ? 'o vídeo ' : 'o áudio ') + (i + 1), onclick: () => abrirMidia(pid, m.mid, ro) });
  if (m.t) b.append(h('img', { src: m.t, alt: m.legenda || (m.tipo === 'video' ? 'Vídeo ' : 'Foto ') + (i + 1) }));
  else b.append(m.tipo === 'audio' ? 'Nota de voz' : m.tipo === 'video' ? 'Vídeo' : 'Foto');
  if (m.tipo === 'video') b.append(h('span', { class: 'est', text: '▶ ' + mmss(m.dur) }));
  if (m.tipo === 'audio') b.append(h('span', { class: 'est', text: mmss(m.dur) }));
  return b;
}
function cartaoPonto(v, ar, d, ro) {
  const p = S.pontos.get(d.pid) || { resposta: '', campos: {}, nota: '', midias: [] }; const pid = d.pid; const rot = d.rot === 'ant' ? RESP_ANT : d.rot === 'cf' ? RESP_CF : d.rot === 'ob' ? RESP_OB : RESP;
  const card = h('section', { class: 'card ponto', id: 'p-' + pid, 'data-r': p.resposta || '' });
  const mexe = () => pontoLocal(pid, ar.id);
  if (d.extra) {
    const t = h('input', { type: 'text', id: 'tit-' + pid, placeholder: d.fora ? 'O que existe na empresa e não foi declarado' : d.contra ? 'Qual trecho não está sendo seguido' : 'O que foi visto, em poucas palavras', disabled: ro }); t.value = p.titulo || '';
    t.addEventListener('input', () => { mexe().titulo = t.value; salvaPonto(pid); });
    card.append(h('label', { class: 'campo' }, d.fora ? 'Item que não está no processo' : d.contra ? 'Situação que contraria o documento' : 'Outro achado', t));
  } else card.append(h('div', { class: 'linha' }, h('h3', { class: 'cresce', text: d.t }), d.f ? h('span', { class: 'ficha', title: 'Ficha da biblioteca', text: d.f }) : null));
  if (d.a) card.append(h('p', { class: 'small muted', text: d.a }));
  if (d.fonte) card.append(h('p', { class: 'fonte', text: 'Fonte: ' + d.fonte }));
  const opcoes = Object.keys(rot);
  if (d.fora) card.append(h('span', { class: 'pill', 'data-s': 'campo', style: 'align-self:flex-start', text: 'Não consta no processo' })); // a resposta deste item é sempre a mesma
  else if (d.contra) card.append(h('span', { class: 'pill', 'data-s': 'campo', style: 'align-self:flex-start', text: 'Contraria o documento' })); // idem: quem registrou por engano usa "Remover"

  else card.append(h('div', { class: 'resp', 'data-n': String(opcoes.length), role: 'group', 'aria-label': 'Resposta' }, opcoes.map((k) => h('button', { type: 'button', 'data-v': k, 'aria-pressed': String(p.resposta === k), disabled: ro, onclick: () => { const q = mexe(); q.resposta = q.resposta === k ? '' : k; if (q.resposta && q.resposta !== 'nv' && texto(q.nota) === NV_AUTO) q.nota = ''; salvaPonto(pid, true); atualizaResumo(); pintaPonto(pid); } }, rot[k]))));
  if (d.extra && !ro) {
    const oQue = d.fora ? 'item' : d.contra ? 'registro' : 'achado';
    const b = h('button', { class: 'link small', type: 'button', 'data-acao': 'remover' }, 'Remover este ' + oQue);
    doisToques(b, 'Remover este ' + oQue, 'Toque de novo para remover o ' + oQue + ' e os arquivos dele', async () => {
      const q = mexe(); const ms = (q.midias || []).slice(); q.removido = true;
      for (const m of ms) await apagaMidia(pid, m.mid);
      await salvaPonto(pid, true); atualizaResumo(); const c = $('p-' + pid); if (c) c.remove();
    });
    card.append(b);
  }
  if (!p.resposta) return card;
  for (const [k, perg, tipo] of perguntasDe(d, p.resposta)) {
    const val = (p.campos || {})[k] || '';
    if (tipo === 'sn') card.append(h('div', { class: 'campo' }, h('span', { text: perg }), h('div', { class: 'sn', role: 'group', 'aria-label': perg }, ['Sim', 'Não', 'Não sei'].map((o) => h('button', { type: 'button', 'aria-pressed': String(val === o), disabled: ro, onclick: () => { const q = mexe(); q.campos[k] = q.campos[k] === o ? '' : o; salvaPonto(pid, true); pintaPonto(pid); } }, o)))));
    else {
      const inp = h('input', { type: 'text', id: 'c-' + pid + '-' + k, autocomplete: 'off', disabled: ro }); inp.value = val;
      inp.addEventListener('input', () => { mexe().campos[k] = inp.value; salvaPonto(pid); });
      card.append(h('label', { class: 'campo' }, perg, h('span', { class: 'linha' }, h('span', { class: 'cresce' }, inp), ro || d.rot === 'ob' ? null : h('button', { class: 'btn leve', type: 'button', onclick: (ev) => { ev.preventDefault(); inp.value = 'Não sei'; mexe().campos[k] = 'Não sei'; salvaPonto(pid, true); } }, 'Não sei'))));
    }
  }
  const nota = h('textarea', { id: 'n-' + pid, rows: 3, disabled: ro, placeholder: p.resposta === 'nv' ? 'Por que não foi possível verificar?' : 'O que você viu, onde e em que quantidade. Digite ou use o microfone do teclado.' }); nota.value = p.nota || '';
  nota.addEventListener('input', () => { mexe().nota = nota.value; salvaPonto(pid); });
  card.append(h('label', { class: 'campo' }, 'Nota', nota));
  if (p.resposta !== 'na') {
    const ms = p.midias || [];
    if (ms.length) card.append(h('div', { class: 'fotos' }, ms.map((m, i) => miniatura(pid, m, i, ro))));
    const semF = semFotos(v); // sem autorização da empresa, o aplicativo não oferece foto nem vídeo: fica a nota escrita ou falada
    if (!ro) {
      const alvo = { vid: v.vid, pid, areaId: ar.id };
      card.append(h('div', { class: 'botoes tres' },
        semF ? null : h('button', { class: 'btn', type: 'button', 'data-acao': 'foto', onclick: () => pedeMidia(alvo, 'foto') }, 'Foto'),
        semF ? null : h('button', { class: 'btn', type: 'button', 'data-acao': 'video', onclick: () => pedeMidia(alvo, 'video') }, 'Vídeo'),
        h('button', { class: 'btn', type: 'button', 'data-acao': 'voz', onclick: (ev) => gravaVoz(alvo, ev.currentTarget) }, 'Nota de voz')),
        semF ? h('p', { class: 'small muted', 'data-aviso': 'sem-fotos', text: 'A empresa não autorizou fotos nem vídeos. Descreva na nota ou grave uma nota de voz.' })
          : h('button', { class: 'link small', type: 'button', 'data-acao': 'galeria', onclick: () => { if (!cabeMais(alvo)) return; alvoArquivo = alvo; const i = $('in-galeria'); i.value = ''; i.click(); } }, 'Escolher fotos ou vídeos da galeria'));
    }
    if (p.resposta === 'atencao' && !d.semFoto && !imagensDe(p).length && !semF) card.append(h('p', { class: 'small', style: 'color:var(--warn)', text: (d.fora ? 'Item que não está no processo' : d.rot === 'cf' ? 'Item que diverge do processo' : d.rot === 'ob' ? 'Obrigação não cumprida' : 'Ponto de atenção') + ' precisa de ao menos uma foto ou um vídeo.' }));
  }
  return card;
}

/* ------------------------------------------------------------------ captura: câmera do aplicativo, câmera do celular, galeria, voz */
let alvoArquivo = null;
function cabeMais(alvo) {
  const p = S.pontos.get(alvo.pid);
  if (p && (p.midias || []).length >= MAX_MIDIAS) { avisar('Limite de ' + MAX_MIDIAS + ' arquivos por ponto. Registre outro achado para continuar.'); return false; }
  return true;
}
function pedeMidia(alvo, modo) {
  if (!cabeMais(alvo)) return;
  if (navigator.mediaDevices && navigator.mediaDevices.getUserMedia && window.isSecureContext && (modo === 'foto' || window.MediaRecorder)) abrirCamera(alvo, modo);
  else cameraDoCelular(alvo, modo);
}
function cameraDoCelular(alvo, modo) { alvoArquivo = alvo; const i = $(modo === 'video' ? 'in-video' : 'in-camera'); i.value = ''; i.click(); }
/* Posição de foto e vídeo que vêm de fora da câmera do aplicativo (1.3.2). A posição de agora só vale para o que acabou
   de ser feito. A data do arquivo (lastModified) não serve para decidir: o seletor de fotos do Android costuma não
   informá-la (chega 0 ou com a hora de agora). Vale a origem (câmera do celular ou galeria) e a data que a câmera grava
   dentro do próprio arquivo (foto: EXIF DateTimeOriginal; vídeo: caixa mvhd do MP4). */
const ARQUIVO_RECENTE = 5 * 60 * 1000; // feito há até 5 minutos: a posição de agora ainda vale
const dataPlausivel = (t) => t > Date.UTC(2000, 0, 1) && t < Date.now() + 86400000 ? t : 0;
function lerExif(b, t0, fim) { // b: DataView do começo do JPEG; t0: início do cabeçalho TIFF; devolve a hora em ms ou 0
  const ordem = b.getUint16(t0); const le = ordem === 0x4949; if (!le && ordem !== 0x4D4D) return 0;
  const u16 = (q) => b.getUint16(t0 + q, le), u32 = (q) => b.getUint32(t0 + q, le);
  if (u16(2) !== 42) return 0;
  const campo = (ifd, tag) => { const n = Math.min(u16(ifd), 512); for (let k = 0; k < n; k++) { const e = ifd + 2 + k * 12; if (u16(e) === tag) return e; } return -1; };
  const asc = (e) => { const n = Math.min(u32(e + 4), 64); const ini = t0 + (n <= 4 ? e + 8 : u32(e + 8)); let s = ''; for (let k = 0; k < n && ini + k < fim; k++) { const c = b.getUint8(ini + k); if (!c) break; s += String.fromCharCode(c); } return s; };
  const pExif = campo(u32(4), 0x8769); if (pExif < 0) return 0;
  const exif = u32(pExif + 8); const eData = campo(exif, 0x9003); if (eData < 0) return 0;   // DateTimeOriginal: hora local de quando a foto foi tirada
  const d = /^(\d{4}):(\d{2}):(\d{2}) (\d{2}):(\d{2}):(\d{2})/.exec(asc(eData)); if (!d) return 0;
  const [a, me, di, hh, mi, ss] = d.slice(1).map(Number);
  const eFuso = campo(exif, 0x9011); const f = eFuso < 0 ? null : /^([+-])(\d{2}):(\d{2})$/.exec(asc(eFuso));   // OffsetTimeOriginal, quando a câmera grava
  const t = f ? Date.UTC(a, me - 1, di, hh, mi, ss) - (f[1] === '-' ? -1 : 1) * (Number(f[2]) * 60 + Number(f[3])) * 60000 : new Date(a, me - 1, di, hh, mi, ss).getTime();
  return dataPlausivel(t);
}
async function dataDaFoto(file) { // quando a foto foi tirada, pelo EXIF do JPEG; 0 se a foto não diz
  try {
    const b = new DataView(await file.slice(0, 256 * 1024).arrayBuffer());
    if (b.byteLength < 4 || b.getUint16(0) !== 0xFFD8) return 0;
    for (let i = 2; i + 4 <= b.byteLength;) {
      const marca = b.getUint16(i); const tam = b.getUint16(i + 2);
      if ((marca & 0xFF00) !== 0xFF00 || marca === 0xFFDA || tam < 2) return 0;
      if (marca === 0xFFE1 && i + 10 <= b.byteLength && b.getUint32(i + 4) === 0x45786966 && b.getUint16(i + 8) === 0) return lerExif(b, i + 10, Math.min(b.byteLength, i + 2 + tam));
      i += 2 + tam;
    }
  } catch (e) { /* sem data */ }
  return 0;
}
async function dataDoVideo(file) { // quando o vídeo foi gravado, pela caixa mvhd do MP4 (em UTC); 0 se o arquivo não diz
  try {
    const ler = async (ini, n) => new DataView(await file.slice(ini, ini + n).arrayBuffer());
    let i = 0;
    for (let k = 0; k < 64 && i + 8 <= file.size; k++) {
      const c = await ler(i, 16); if (c.byteLength < 8) return 0;
      let tam = c.getUint32(0); let cab = 8;
      if (tam === 1) { if (c.byteLength < 16) return 0; tam = c.getUint32(8) * 4294967296 + c.getUint32(12); cab = 16; } else if (tam === 0) tam = file.size - i;
      if (tam < cab) return 0;
      if (c.getUint32(4) === 0x6D6F6F76) { // moov
        const fimMoov = Math.min(file.size, i + tam);
        for (let j = i + cab, q = 0; q < 64 && j + 20 <= fimMoov; q++) {
          const s = await ler(j, 20); if (s.byteLength < 20) return 0;
          if (s.getUint32(4) === 0x6D766864) { const seg = s.getUint8(8) === 1 ? s.getUint32(12) * 4294967296 + s.getUint32(16) : s.getUint32(12); return seg ? dataPlausivel((seg - 2082844800) * 1000) : 0; } // mvhd
          const t2 = s.getUint32(0); if (t2 < 8) return 0; j += t2;
        }
        return 0;
      }
      i += tam;
    }
  } catch (e) { /* sem data */ }
  return 0;
}
const dataDoArquivo = (file) => Number(file && file.lastModified) || 0;
async function recebeFotos(ev) {
  const files = [...(ev.target.files || [])]; const alvo = alvoArquivo; const daGaleria = ev.target.id === 'in-galeria'; ev.target.value = ''; if (!alvo || !files.length) return;
  for (const file of files) {
    if (S.vid !== alvo.vid || !cabeMais(alvo)) break;
    if (/^video\//.test(file.type) || /\.(mp4|mov|3gp|webm|mkv)$/i.test(file.name || '')) { await guardaVideoPronto(alvo, file, daGaleria); continue; }
    const tirada = await dataDaFoto(file);   // antes de reduzir: a foto reduzida perde o EXIF
    // da galeria, só a data gravada na foto prova que ela acabou de ser tirada; da câmera do celular, a foto sem data é a que acabou de ser tirada
    const agora = tirada ? Math.abs(Date.now() - tirada) <= ARQUIVO_RECENTE : !daGaleria;   // data no futuro: relógios em desacordo, não prova nada
    let r; try { r = await novaFoto(file); } catch (e) { avisar('Não consegui ler uma das imagens. Tente tirar a foto de novo.'); continue; }
    const em = new Date(tirada || (daGaleria ? dataDoArquivo(file) : 0) || Date.now()).toISOString();
    try { await guardaMidia(alvo, { tipo: 'foto', blob: r.blob, mime: 'image/jpeg', mini: r.mini, em, semPos: agora ? '' : 'antes', origem: daGaleria ? 'galeria' : '', dataFoto: !!tirada }); } catch (e) { break; }
  }
}
async function recebeVideo(ev) {
  const file = (ev.target.files || [])[0]; const alvo = alvoArquivo; ev.target.value = ''; if (!alvo || !file || S.vid !== alvo.vid) return;
  await guardaVideoPronto(alvo, file, false);
}
async function guardaVideoPronto(alvo, file, daGaleria) { // vídeo gravado fora do aplicativo (câmera do celular ou galeria)
  if (file.size > VIDEO_NATIVO_MAX) { avisar('Vídeo grande demais (' + tamanho(file.size) + '). Grave um vídeo mais curto, de até 30 segundos.', 7000); return; }
  avisar('Guardando o vídeo…');
  const gravado = await dataDoVideo(file);
  // da galeria, o vídeo nunca leva a posição de agora (o arquivo pode ter sido convertido e trazer a data da conversão); da câmera do celular, só se não tiver data antiga
  const agora = !daGaleria && !(gravado && Math.abs(Date.now() - gravado) > ARQUIVO_RECENTE);
  const { mini, dur } = await miniDoVideo(file);
  const em = new Date(gravado || (daGaleria ? dataDoArquivo(file) : 0) || Date.now()).toISOString();
  try { await guardaMidia(alvo, { tipo: 'video', blob: file, mime: file.type || 'video/mp4', mini, dur, nome: file.name, em, semPos: agora ? '' : 'antes', origem: daGaleria ? 'galeria' : '', dataFoto: !!gravado }); avisar('Vídeo guardado no aparelho (' + tamanho(file.size) + ').'); } catch (e) { /* aviso já dado */ }
}
async function recebeDocs(ev) {
  const files = [...(ev.target.files || [])]; const alvo = alvoArquivo; ev.target.value = ''; if (!alvo || !files.length) return;
  for (const file of files) {
    if (S.vid !== alvo.vid) break;
    if (file.size > DOC_MAX) { avisar('O arquivo "' + file.name + '" tem ' + tamanho(file.size) + '. O limite por documento é ' + tamanho(DOC_MAX) + '.', 7000); continue; }
    try { await guardaMidia(alvo, { tipo: 'doc', blob: file, mime: file.type || 'application/octet-stream', nome: file.name, semPos: 'doc' }); } catch (e) { break; }   // a posição de onde o documento foi anexado não informa nada
  }
  if (S.vid === alvo.vid && S.tela === 'visita') { S.prepAberta = true; pintar(); }
}
$('in-camera').addEventListener('change', recebeFotos); $('in-galeria').addEventListener('change', recebeFotos);
$('in-video').addEventListener('change', recebeVideo); $('in-doc').addEventListener('change', recebeDocs);

const Cam = { box: null, video: null, stream: null, modo: 'foto', rec: null, partes: [], t0: 0, timer: null, alvo: null, feitos: 0, trava: null, ocupado: false, semSom: false };
function tipoDeVideo() {
  const ts = ['video/mp4;codecs=avc1.42E01E,mp4a.40.2', 'video/webm;codecs=h264,opus', 'video/webm;codecs=vp8,opus', 'video/webm;codecs=vp9,opus', 'video/webm', 'video/mp4'];
  return ts.find((t) => { try { return MediaRecorder.isTypeSupported(t); } catch (e) { return false; } }) || '';
}
function camPara() { if (Cam.stream) { for (const t of Cam.stream.getTracks()) { try { t.stop(); } catch (e) { /* segue */ } } Cam.stream = null; } }
function camFecha() {
  if (Cam.rec && Cam.rec.state !== 'inactive') { try { Cam.rec.stop(); } catch (e) { /* segue */ } }
  clearInterval(Cam.timer); camPara();
  if (Cam.trava) { try { Cam.trava.release(); } catch (e) { /* segue */ } Cam.trava = null; }
  if (Cam.box) { Cam.box.remove(); Cam.box = null; }
  if (Cam.alvo && S.vid === Cam.alvo.vid) pintaPonto(Cam.alvo.pid);
}
async function camLiga(modo) {
  camPara(); Cam.modo = modo; Cam.semSom = false; camPinta('Ligando a câmera…');
  const video = { facingMode: { ideal: 'environment' }, width: { ideal: modo === 'video' ? 1280 : 1920 }, height: { ideal: modo === 'video' ? 720 : 1080 } };
  if (modo === 'video') video.frameRate = { ideal: 30, max: 30 };
  const audio = modo === 'video' ? { echoCancellation: false, noiseSuppression: true, autoGainControl: true } : false;
  try { Cam.stream = await navigator.mediaDevices.getUserMedia({ video, audio }); }
  catch (e) {
    if (modo === 'video') { try { Cam.stream = await navigator.mediaDevices.getUserMedia({ video, audio: false }); Cam.semSom = true; } catch (e2) { Cam.stream = null; } }
    if (!Cam.stream) { const alvo = Cam.alvo; camFecha(); avisar('Não consegui ligar a câmera dentro do aplicativo. Abrindo a câmera do celular.', 5000); cameraDoCelular(alvo, modo); return; }
  }
  if (!Cam.box) { camPara(); return; }
  Cam.video.srcObject = Cam.stream; try { await Cam.video.play(); } catch (e) { /* o toque do usuário já liberou */ }
  camPinta();
}
function camPinta(msg) {
  if (!Cam.box) return; const gravando = !!(Cam.rec && Cam.rec.state === 'recording');
  const info = Cam.box.querySelector('.cam-info'); const disp = Cam.box.querySelector('.disparo');
  for (const b of Cam.box.querySelectorAll('[data-modo]')) { b.setAttribute('aria-pressed', String(b.dataset.modo === Cam.modo)); b.disabled = gravando; }
  disp.dataset.g = gravando ? '1' : '0'; disp.setAttribute('aria-label', Cam.modo === 'foto' ? 'Tirar a foto' : gravando ? 'Parar a gravação' : 'Começar a gravar');
  if (msg) { info.textContent = msg; return; }
  if (gravando) { const s = (Date.now() - Cam.t0) / 1000; info.textContent = 'Gravando ' + mmss(s) + ' de ' + mmss(VIDEO_MAX_S) + ' · fale o que você está vendo'; }
  else if (Cam.modo === 'video') info.textContent = (Cam.semSom ? 'Microfone bloqueado: o vídeo ficará sem som. ' : '') + 'Vídeo curto, de até ' + VIDEO_MAX_S + ' segundos. Fale o que você está vendo.';
  else info.textContent = Cam.feitos ? Cam.feitos + (Cam.feitos === 1 ? ' registro guardado neste ponto.' : ' registros guardados neste ponto.') : 'Enquadre e toque no botão.';
}
function abrirCamera(alvo, modo) {
  Cam.alvo = alvo; Cam.feitos = 0; Cam.ocupado = false;
  Cam.video = h('video', { playsinline: true, muted: true, autoplay: true }); Cam.video.muted = true;
  Cam.box = h('div', { class: 'cam', role: 'dialog', 'aria-label': 'Câmera' },
    h('div', { class: 'cam-topo' }, h('button', { class: 'btn leve', type: 'button', id: 'cam-fechar', onclick: camFecha }, 'Concluir'), h('div', { class: 'cam-info', role: 'status' })),
    Cam.video,
    h('div', { class: 'cam-base' },
      h('button', { class: 'btn leve', type: 'button', 'data-modo': 'foto', onclick: () => { if (Cam.modo !== 'foto') camLiga('foto'); } }, 'Foto'),
      h('button', { class: 'disparo', type: 'button', id: 'cam-disparo', onclick: camDisparo }),
      h('button', { class: 'btn leve', type: 'button', 'data-modo': 'video', disabled: !window.MediaRecorder, onclick: () => { if (Cam.modo !== 'video') camLiga('video'); } }, 'Vídeo')));
  document.body.append(Cam.box);
  camLiga(modo);
}
async function camDisparo() {
  if (!Cam.stream || Cam.ocupado) return;
  if (Cam.modo === 'foto') {
    if (!cabeMais(Cam.alvo)) return;
    Cam.ocupado = true; camPinta('Guardando a foto…');
    try {
      const track = Cam.stream.getVideoTracks()[0]; let bruto = null;
      if (window.ImageCapture && track) { try { bruto = await comPrazo(new ImageCapture(track).takePhoto(), 8000); } catch (e) { bruto = null; } }
      if (!bruto) bruto = await paraBlob(desenhar(Cam.video, 4000), 0.92);
      const r = await novaFoto(bruto);
      await guardaMidia(Cam.alvo, { tipo: 'foto', blob: r.blob, mime: 'image/jpeg', mini: r.mini });
      Cam.feitos += 1;
    } catch (e) { avisar('Não consegui guardar a foto. Tente de novo.'); }
    Cam.ocupado = false; camPinta();
    return;
  }
  if (Cam.rec && Cam.rec.state === 'recording') { Cam.rec.stop(); return; }
  if (!cabeMais(Cam.alvo)) return;
  const mime = tipoDeVideo(); let mini = '';
  try { mini = desenhar(Cam.video, 200).toDataURL('image/jpeg', 0.55); } catch (e) { mini = ''; }
  try { Cam.rec = new MediaRecorder(Cam.stream, Object.assign({ videoBitsPerSecond: VIDEO_BPS, audioBitsPerSecond: AUDIO_BPS_VIDEO }, mime ? { mimeType: mime } : {})); }
  catch (e) { avisar('Este aparelho não grava vídeo dentro do aplicativo. Abrindo a câmera do celular.'); const alvo = Cam.alvo; camFecha(); cameraDoCelular(alvo, 'video'); return; }
  Cam.partes = []; const rec = Cam.rec; const alvo = Cam.alvo;
  rec.ondataavailable = (ev) => { if (ev.data && ev.data.size) Cam.partes.push(ev.data); };
  rec.onstop = async () => {
    clearInterval(Cam.timer); const dur = (Date.now() - Cam.t0) / 1000; const partes = Cam.partes; Cam.partes = []; Cam.rec = null;
    if (Cam.trava) { try { Cam.trava.release(); } catch (e) { /* segue */ } Cam.trava = null; }
    const blob = new Blob(partes, { type: (rec.mimeType || mime || 'video/webm').split(';')[0] });
    if (!blob.size) { avisar('A gravação ficou vazia. Tente de novo.'); camPinta(); return; }
    camPinta('Guardando o vídeo…');
    try { await guardaMidia(alvo, { tipo: 'video', blob, mime: blob.type, mini, dur }); Cam.feitos += 1; avisar('Vídeo de ' + mmss(dur) + ' guardado no aparelho (' + tamanho(blob.size) + ').'); } catch (e) { /* aviso já dado */ }
    camPinta();
  };
  rec.start(1000); Cam.t0 = Date.now();
  try { if (navigator.wakeLock) Cam.trava = await navigator.wakeLock.request('screen'); } catch (e) { Cam.trava = null; }
  Cam.timer = setInterval(() => { if (!Cam.rec) return; if ((Date.now() - Cam.t0) / 1000 >= VIDEO_MAX_S) { try { Cam.rec.stop(); } catch (e) { /* segue */ } } else camPinta(); }, 250);
  camPinta();
}
const Voz = { rec: null, stream: null, timer: null, t0: 0, botao: null };
async function gravaVoz(alvo, botao) {
  if (Voz.rec) { if (Voz.botao === botao || !Voz.botao.isConnected) { try { Voz.rec.stop(); } catch (e) { /* segue */ } } else avisar('Já existe uma nota de voz sendo gravada em outro ponto.'); return; }
  if (!cabeMais(alvo)) return;
  if (!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia && window.MediaRecorder)) { avisar('Este aparelho não grava áudio dentro do aplicativo. Use o microfone do teclado para ditar a nota.', 6000); return; }
  let stream; try { stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: true, autoGainControl: true } }); }
  catch (e) { avisar('O microfone está bloqueado para este aplicativo. Libere o microfone nas permissões do site ou dite a nota pelo teclado.', 7000); return; }
  const tipos = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus']; const mime = tipos.find((t) => { try { return MediaRecorder.isTypeSupported(t); } catch (e) { return false; } }) || '';
  let rec; try { rec = new MediaRecorder(stream, Object.assign({ audioBitsPerSecond: AUDIO_BPS_NOTA }, mime ? { mimeType: mime } : {})); } catch (e) { for (const t of stream.getTracks()) t.stop(); avisar('Não consegui iniciar a gravação de áudio.'); return; }
  const partes = []; Voz.rec = rec; Voz.stream = stream; Voz.botao = botao; Voz.t0 = Date.now();
  const rotulo = () => { if (Voz.botao && Voz.botao.isConnected) Voz.botao.textContent = 'Parar ' + mmss((Date.now() - Voz.t0) / 1000); };
  rec.ondataavailable = (ev) => { if (ev.data && ev.data.size) partes.push(ev.data); };
  rec.onstop = async () => {
    clearInterval(Voz.timer); const dur = (Date.now() - Voz.t0) / 1000; for (const t of stream.getTracks()) t.stop();
    const b = Voz.botao; Voz.rec = null; Voz.stream = null; Voz.botao = null; if (b && b.isConnected) b.textContent = 'Nota de voz';
    const blob = new Blob(partes, { type: (rec.mimeType || mime || 'audio/webm').split(';')[0] });
    if (!blob.size || dur < 0.8) { avisar('A nota de voz ficou curta demais e não foi guardada.'); return; }
    try { await guardaMidia(alvo, { tipo: 'audio', blob, mime: blob.type, dur }); avisar('Nota de voz de ' + mmss(dur) + ' guardada no aparelho.'); } catch (e) { /* aviso já dado */ }
  };
  rec.start(1000); rotulo();
  Voz.timer = setInterval(() => { if (!Voz.rec) return; if ((Date.now() - Voz.t0) / 1000 >= AUDIO_MAX_S) { try { Voz.rec.stop(); } catch (e) { /* segue */ } } else rotulo(); }, 500);
}

/* ------------------------------------------------------------------ ver um arquivo */
function abrirMidia(pid, mid, ro) {
  const v = S.visitas.get(S.vid); if (!v) return;
  const lista = () => pid === '_preparo' ? ((v.preparo && v.preparo.docs) || []) : ((S.pontos.get(pid) || {}).midias || []);
  const atual = () => lista().find((x) => x.mid === mid) || null;
  const m = atual(); if (!m) return;
  let visor;
  if (m.tipo === 'foto') { visor = h('img', { src: m.t || '', alt: m.legenda || 'Foto' }); urlDaMidia(mid).then((u) => { if (u && visor.isConnected) visor.src = u; }); }
  else if (m.tipo === 'video') { visor = h('video', { controls: true, playsinline: true, preload: 'metadata' }); if (m.t) visor.poster = m.t; urlDaMidia(mid).then((u) => { if (u && visor.isConnected) visor.src = u; }); }
  else if (m.tipo === 'audio') { visor = h('audio', { controls: true, preload: 'metadata' }); urlDaMidia(mid).then((u) => { if (u && visor.isConnected) visor.src = u; }); }
  else if (/^image\//.test(m.mime || '')) { visor = h('img', { src: '', alt: m.legenda || m.nome || 'Documento' }); urlDaMidia(mid).then((u) => { if (u && visor.isConnected) visor.src = u; }); }
  else { visor = h('a', { class: 'btn', download: m.nome || m.arquivo, text: 'Salvar nos downloads para abrir' }); urlDaMidia(mid).then((u) => { if (u && visor.isConnected) visor.href = u; }); }
  const leg = h('input', { type: 'text', id: 'leg-' + mid, placeholder: m.tipo === 'doc' ? 'Que documento é este' : 'O que este registro mostra', disabled: ro }); leg.value = m.legenda || '';
  leg.addEventListener('input', () => { const a = atual(); if (!a) return; a.legenda = leg.value; if (pid === '_preparo') salvaVisita(v); else salvaPonto(pid); });
  const fechar = () => { const md = box.querySelector('video, audio'); if (md) { try { md.pause(); } catch (e) { /* segue */ } } box.remove(); if (pid === '_preparo') { if (S.tela === 'visita') { S.prepAberta = true; pintar(); } } else pintaPonto(pid); };
  const exc = h('button', { class: 'btn perigo', type: 'button', id: 'midia-excluir' }, 'Excluir');
  doisToques(exc, 'Excluir', 'Toque de novo para excluir', async () => { await apagaMidia(pid, mid); fechar(); });
  const g = m.gps; const onde = g ? ' Posição: ' + g.lat.toFixed(5) + ', ' + g.lon.toFixed(5) + ' (precisão de ' + g.acc + ' m).' : (m.tipo === 'doc' ? '' : m.semPos ? ' Sem posição: arquivo escolhido da galeria ou feito antes de ser anexado; o aplicativo não sabe onde ele foi feito.' : ' Sem posição de GPS.');
  const quando = m.origem === 'galeria' && !m.dataFoto ? 'Data do arquivo informada pelo celular (pode não ser a de quando ele foi feito): ' : m.dataFoto ? 'Feito em ' : 'Registrado em ';
  const box = h('div', { class: 'luz', role: 'dialog', 'aria-label': 'Registro' }, visor,
    h('p', { class: 'small muted', text: (m.nome ? m.nome + '. ' : '') + quando + horaBR(m.em) + ', ' + tamanho(m.bytes) + (m.dur ? ', duração ' + mmss(m.dur) : '') + '.' + onde + (m.recuperada ? ' Arquivo recuperado depois de um fechamento inesperado.' : '') }),
    h('label', { class: 'campo' }, 'Legenda', leg),
    h('div', { class: 'botoes' }, h('button', { class: 'btn pri', type: 'button', id: 'midia-fechar', onclick: fechar }, 'Fechar'), ro ? null : exc));
  document.body.append(box);
}

/* ------------------------------------------------------------------ tela: pendências e conclusão */
function telaPendencias(v) {
  const itens = []; const semResp = [];
  if (!texto(v.acompanhante)) itens.push({ texto: 'Informar quem acompanhou a visita, na tela da visita.', acao: () => ir('visita') });
  if (!(v.autorizacao && v.autorizacao.ok)) itens.push({ texto: 'Responder se a empresa autorizou fotos e vídeos, na tela da visita.', acao: () => ir('visita') });
  if ((S.cfg.roteiro.tipos || []).length && !v.tipo) itens.push({ texto: 'Escolher o tipo de vistoria, em "Preparação da visita".', acao: () => { S.prepAberta = true; ir('visita'); } });
  for (const ar of areasDaVisita(v)) for (const d of pontosDaArea(v, ar)) {
    const p = S.pontos.get(d.pid); const fs = faltasDoPonto(d, p, v);
    if (fs[0] === 'sem resposta') semResp.push({ ar, d });
    else for (const f of fs) itens.push({ texto: ar.nome + ', ' + (d.extra ? ((p && p.titulo) || (d.fora ? 'item que não está no processo' : d.contra ? 'situação que contraria o documento' : 'outro achado')) : d.t) + ': ' + f + '.', acao: () => ir('area', { areaId: ar.id }) });
  }
  const out = [h('h2', { text: 'Pendências antes de concluir' }), h('p', { class: 'small muted', text: 'O que fica sem resposta agora vira pergunta depois, quando ninguém mais lembra. Resolva aqui, ainda na empresa.' })];
  if (semResp.length) {
    const lote = semResp.filter((s) => s.d.rot !== 'ob'); const obSem = semResp.length - lote.length;   // as obrigações dos documentos não entram no botão coletivo
    const porArea = new Map(); for (const s of semResp) porArea.set(s.ar.id, { nome: s.ar.nome, n: ((porArea.get(s.ar.id) || {}).n || 0) + 1 });
    out.push(h('div', { class: 'card' }, h('h3', { text: semResp.length + (semResp.length === 1 ? ' ponto sem resposta' : ' pontos sem resposta') }),
      h('ul', { class: 'lista-pend' }, [...porArea.entries()].map(([id, x]) => h('li', null, h('button', { class: 'link', type: 'button', onclick: () => ir('area', { areaId: id }) }, x.nome + ': ' + x.n)))),
      lote.length ? h('button', { class: 'btn', type: 'button', id: 'btn-nv', onclick: async () => {
        for (const s of lote) { const p = pontoLocal(s.d.pid, s.ar.id); p.resposta = 'nv'; if (!texto(p.nota)) p.nota = NV_AUTO; salvaPonto(s.d.pid); }
        await descarregar(); atualizaResumo(); pintar();
      } }, obSem ? 'Marcar os outros ' + lote.length + ' como "Não verificado"' : 'Marcar todos como "Não verificado"') : null,
      lote.length ? h('p', { class: 'small muted', text: 'Use só para o que realmente não foi visto. O relatório dirá que o item não foi verificado nesta visita.' }) : null,
      obSem ? h('p', { class: 'small', id: 'nv-sem-obrig', text: (obSem === 1 ? '1 obrigação dos documentos está sem resposta e fica' : obSem + ' obrigações dos documentos estão sem resposta e ficam') + ' de fora deste botão: responda a cada uma na área dela. Se uma obrigação não pôde ser verificada, marque "Não verificado" nela e escreva o motivo.' }) : null));
    if (obSem && !lote.length) { const pn = out[out.length - 1].querySelector('#nv-sem-obrig'); if (pn) pn.textContent = (obSem === 1 ? 'O ponto sem resposta é uma obrigação dos documentos: responda a ela na área dela.' : 'Os ' + obSem + ' pontos sem resposta são obrigações dos documentos: responda a cada uma na área dela.') + ' Se uma obrigação não pôde ser verificada, marque "Não verificado" nela e escreva o motivo.'; }
  }
  if (itens.length) out.push(h('div', { class: 'card' }, h('h3', { text: itens.length + (itens.length === 1 ? ' informação faltando' : ' informações faltando') }), h('ul', { class: 'lista-pend' }, itens.map((i) => h('li', null, h('button', { class: 'link', type: 'button', onclick: i.acao }, i.texto))))));
  const livre = !semResp.length && !itens.length;
  if (livre) out.push(h('div', { class: 'aviso bom', text: 'Nada pendente. A visita está completa.' }));
  const r = resumoDaVisita(v);
  out.push(h('p', { class: 'small muted', id: 'resumo-pend', text: r.resp + ' de ' + r.total + ' pontos respondidos, ' + r.atencao + ' de atenção, ' + r.fotos + (r.fotos === 1 ? ' foto, ' : ' fotos, ') + r.videos + (r.videos === 1 ? ' vídeo e ' : ' vídeos e ') + r.audios + (r.audios === 1 ? ' nota de voz.' : ' notas de voz.') + (r.conf || r.fora ? ' Do processo: ' + r.conf + (r.conf === 1 ? ' item para conferir' : ' itens para conferir') + ', ' + r.diverge + (r.diverge === 1 ? ' diverge' : ' divergem') + ' e ' + r.fora + (r.fora === 1 ? ' item encontrado não estava declarado.' : ' itens encontrados não estavam declarados.') : '') + (r.obrig ? ' Obrigações dos documentos: ' + r.obrig + ' para verificar, ' + (r.descumpre === 1 ? '1 não cumprida' : (r.descumpre || 0) + ' não cumpridas') + ' e ' + (r.obnv === 1 ? '1 não verificada.' : (r.obnv || 0) + ' não verificadas.') : '') }));
  out.push(h('button', { class: 'btn pri cheio', type: 'button', id: 'btn-concluir', disabled: !livre, onclick: async () => {
    v.status = 'concluida'; v.concluidaEm = agoraISO(); v.resumo = r; await salvaVisita(v, true); desligaGPS();
    avisar(temReceptor() ? 'Visita concluída. O envio ao escritório começa quando houver sinal.' : 'Visita concluída e guardada neste aparelho.', 6000); ir('visita'); agendaSync(300);
  } }, 'Concluir a visita'));
  return out;
}

/* ------------------------------------------------------------------ cópia da visita em arquivo (ZIP sem compressão) */
const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n += 1) { let c = n; for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
async function crc32(blob) {
  let c = 0xFFFFFFFF; const PASSO = 4 * 1048576;
  for (let pos = 0; pos < blob.size; pos += PASSO) { const u = new Uint8Array(await blob.slice(pos, pos + PASSO).arrayBuffer()); for (let i = 0; i < u.length; i += 1) c = CRC[(c ^ u[i]) & 0xFF] ^ (c >>> 8); }
  return (c ^ 0xFFFFFFFF) >>> 0;
}
async function montaZip(arquivos) { // arquivos: [{ nome, blob }]
  const enc = new TextEncoder(); const partes = []; const central = []; let pos = 0;
  const agora = new Date(); const hora = (agora.getHours() << 11) | (agora.getMinutes() << 5) | (agora.getSeconds() >> 1); const dia = ((agora.getFullYear() - 1980) << 9) | ((agora.getMonth() + 1) << 5) | agora.getDate();
  for (const a of arquivos) {
    const nome = enc.encode(a.nome); const crc = await crc32(a.blob); const tam = a.blob.size;
    const cab = new DataView(new ArrayBuffer(30)); cab.setUint32(0, 0x04034b50, true); cab.setUint16(4, 20, true); cab.setUint16(6, 0x0800, true); cab.setUint16(8, 0, true); cab.setUint16(10, hora, true); cab.setUint16(12, dia, true);
    cab.setUint32(14, crc, true); cab.setUint32(18, tam, true); cab.setUint32(22, tam, true); cab.setUint16(26, nome.length, true); cab.setUint16(28, 0, true);
    partes.push(cab.buffer, nome, a.blob);
    const cen = new DataView(new ArrayBuffer(46)); cen.setUint32(0, 0x02014b50, true); cen.setUint16(4, 20, true); cen.setUint16(6, 20, true); cen.setUint16(8, 0x0800, true); cen.setUint16(10, 0, true); cen.setUint16(12, hora, true); cen.setUint16(14, dia, true);
    cen.setUint32(16, crc, true); cen.setUint32(20, tam, true); cen.setUint32(24, tam, true); cen.setUint16(28, nome.length, true); cen.setUint32(42, pos, true);
    central.push(cen.buffer, nome); pos += 30 + nome.length + tam;
  }
  let tamCentral = 0; for (const c of central) tamCentral += c.byteLength;
  const fim = new DataView(new ArrayBuffer(22)); fim.setUint32(0, 0x06054b50, true); fim.setUint16(8, arquivos.length, true); fim.setUint16(10, arquivos.length, true); fim.setUint32(12, tamCentral, true); fim.setUint32(16, pos, true);
  return new Blob([...partes, ...central, fim.buffer], { type: 'application/zip' });
}
const semAcento = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^A-Za-z0-9 _-]+/g, ' ').trim().replace(/\s+/g, '-').slice(0, 50) || 'visita';
async function copiaDaVisita(v) {
  await descarregar();
  const pontos = await pontosDoBanco(v.vid); const regs = await bd.porIndice('midia', 'vid', v.vid);
  const e = paraEnvio(v, pontos);
  const dados = { formato: 'vistoria-grilo-campo/visita/1', app: VERSAO, geradoEm: agoraISO(), tecnico: S.cfg.tecnico, roteiro: S.cfg.roteiro.versao, visita: e.visita, pontos: e.pontos, manifesto: manifestoDe(v, pontos) };
  const arquivos = [{ nome: 'visita.json', blob: new Blob([JSON.stringify(dados, null, 1)], { type: 'application/json' }) }];
  let total = 0; for (const r of regs) if (r.blob) { arquivos.push({ nome: 'midia/' + r.arquivo, blob: r.blob }); total += r.bytes || 0; }
  if (total > 1500 * 1048576) throw new Error('grande');
  return { blob: await montaZip(arquivos), nome: 'vistoria-' + semAcento(v.cliente) + '-' + (v.data || '') + '.zip', arquivos: arquivos.length - 1 };
}
function blocoCopia(v) {
  const b = h('button', { class: 'btn leve', type: 'button', id: 'btn-copia' }, 'Salvar cópia da visita em arquivo');
  b.addEventListener('click', async () => {
    b.disabled = true; b.textContent = 'Montando o arquivo…';
    try {
      const r = await copiaDaVisita(v); const url = URL.createObjectURL(r.blob);
      const a = h('a', { href: url, download: r.nome, id: 'link-copia' }); document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 120000);
      avisar('Arquivo "' + r.nome + '" salvo nos downloads do celular, com ' + r.arquivos + ' arquivos e ' + tamanho(r.blob.size) + '.', 8000);
    } catch (e) { avisar(e && e.message === 'grande' ? 'A visita é grande demais para um arquivo só. Use o envio ao escritório.' : 'Não consegui montar o arquivo agora.'); }
    b.disabled = false; b.textContent = 'Salvar cópia da visita em arquivo';
  });
  return h('div', { class: 'card' }, b, h('p', { class: 'small muted', text: 'Gera um arquivo .zip com as respostas, as fotos, os vídeos e os áudios desta visita. Serve como cópia de segurança e pode ser entregue ao escritório por qualquer meio.' }));
}

/* ------------------------------------------------------------------ versão do aplicativo (service worker) */
let swReg = null;
function aplicaVersao() { const w = S.novaVersao; if (!w) return; descarregar().then(() => { w.postMessage({ tipo: 'ativar' }); }); }
function procuraVersao() {
  if (!swReg) { avisar('Este navegador não mantém o aplicativo instalado para uso sem internet.'); return; }
  avisar('Procurando atualização…');
  swReg.update().then(() => { setTimeout(() => { if (!S.novaVersao && !swReg.installing) avisar('Você já está na versão mais recente.'); }, 2500); }).catch(() => avisar('Sem internet agora. O aplicativo continua funcionando normalmente.'));
}
function ligaSW() {
  if (!('serviceWorker' in navigator)) return;
  let recarregou = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => { if (recarregou || !S.novaVersao) return; recarregou = true; location.reload(); });
  navigator.serviceWorker.register('sw.js').then((reg) => {
    swReg = reg;
    const olha = (w) => { if (!w) return; const ve = () => { if (w.state === 'installed' && navigator.serviceWorker.controller) { S.novaVersao = w; if (!digitando() && !Cam.box) pintar(); } }; w.addEventListener('statechange', ve); ve(); };
    olha(reg.waiting); reg.addEventListener('updatefound', () => olha(reg.installing));
  }).catch(() => { /* sem service worker: o aplicativo funciona, mas precisa de internet para abrir */ });
}
window.addEventListener('beforeinstallprompt', (ev) => { ev.preventDefault(); S.instalar = ev; if (S.pronto && (S.tela === 'lista' || !S.cfg) && !digitando()) pintar(); });
window.addEventListener('appinstalled', () => { S.instalar = null; if (S.pronto && !digitando()) pintar(); });

/* ------------------------------------------------------------------ início */
async function iniciar() {
  pintar(); ligaSW();
  try {
    const [cfg, visitas, lugar, preps, pmax] = await Promise.all([bd.get('kv', 'cfg'), bd.todos('visitas'), bd.get('kv', 'lugar'), bd.get('kv', 'preps'), bd.get('kv', 'prepMax')]);
    S.cfg = cfg && !validaAtivacao(cfg) ? cfg : null;
    S.prepMax = pmax && typeof pmax === 'object' && !Array.isArray(pmax) ? pmax : {};
    let prepsMudou = false;
    for (const r of Array.isArray(preps) ? preps : []) if (r && r.prid && r.pacote && r.pacote.preparo) {
      // A versão 1.3.0 guardava sem versão do receptor o arquivo aberto (com origem "arquivo", ou "escritorio" quando aberto por cima de uma visita do Drive).
      // Esse registro é de arquivo: não é "entregue por versão anterior do programa do escritório", nem passa a ser quando o Drive entrega a mesma revisão.
      if (!r.rv && r.app === '1.3.0') { r.rv = 'arquivo'; prepsMudou = true; }   // na 1.3.0, o que o Drive entregava levava sempre a versão do receptor: sem ela, o conteúdo veio de arquivo
      S.preps.set(r.prid, r);
    }
    for (const v of visitas || []) { v.sync = v.sync || { rev: 0, revEnviada: 0 }; v.preparo = v.preparo || {}; S.visitas.set(v.vid, v); }
    for (const rec of S.preps.values()) notaRevMax(rec.prid, rec.pacote.rev);
    for (const v of S.visitas.values()) { const pk = v.pacote; if (!pk || !pk.prid) continue; notaRevMax(pk.prid, pk.rev || 1); if (pk.prep0) continue;
      const rec = S.preps.get(pk.prid); if (!rec || rec.pacote.rev !== (pk.rev || 1) || (rec.pacote.geradoEm || '') !== (pk.geradoEm || '')) continue;   // só com a mesma revisão em que a visita começou
      const pr = rec.pacote.preparo; pk.prep0 = marcaPrep({ licenca: clone(pr.licenca), cadris: clone(pr.cadris), exigencias: clone(pr.exigencias), anteriores: clone(pr.anteriores), pedir: clone(pr.pedir) }); if (pk.tipo === undefined) pk.tipo = rec.pacote.tipo || '';
      gravaVisitaSemTocar(v);
    }
    if (prepsMudou || S.prepMaxSuja) await gravaPreps();
    S.pronto = true;
    try { if (navigator.storage && navigator.storage.estimate) navigator.storage.estimate().then((u) => { S.uso = u; if (S.tela === 'lista' && !digitando()) pintar(); }); } catch (e) { /* opcional */ }
    await contaPendentes();
    const link = lerLink();
    if (link && link.erro) S.erroAtivacao = 'O link de ativação está incompleto. Abra de novo o link que você recebeu, sem cortar nenhum pedaço.';
    const mesmo = link && !link.erro && S.cfg && S.cfg.receptor && S.cfg.receptor.url === link.url && S.cfg.receptor.chave === link.chave;
    if (link && !link.erro && !mesmo) { if (S.cfg) S.linkPendente = link; else { await ativaPorLink(link); } }
    if (S.cfg && !S.linkPendente && lugar && lugar.vid && S.visitas.has(lugar.vid)) await abrirVisita(lugar.vid, lugar);
    else pintar();
    agendaSync(2500);
  } catch (e) {
    console.error(e); S.pronto = true;
    S.erroFatal = 'Este navegador não permitiu guardar dados no aparelho. Abra o aplicativo no Chrome, fora do modo anônimo, e tente de novo.';
    pintar();
  }
}
window.vgCampo = { versao: VERSAO }; // identificação simples para suporte
iniciar();
})();
