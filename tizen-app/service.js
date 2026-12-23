/*
 * tizen-app/service.js — CARGADOR del servicio de Faro en la app instalada (.wgt).
 *
 * El servicio real (proxy CORS + web de ajustes remotos) es el service.js de la raíz del repo. Antes iba
 * copiado dentro del .wgt y solo cambiaba reinstalando; ahora este cargador, que casi nunca cambia, lo
 * mantiene al día igual que la app:
 *   1) Arranca YA con la copia más reciente que tenga: la última descargada (caché en tmp) o la que trae
 *      el paquete (service-core.js). Así la app nunca espera a la red para tener proxy.
 *   2) En segundo plano busca la última etiqueta vX.Y.Z (o la versión fijada desde el móvil) y descarga
 *      <tag>/service.js de jsDelivr. Si es distinta, comprueba que compila, para la versión actual,
 *      arranca la nueva y verifica /ping; si no responde, vuelve a la anterior. El PIN se conserva.
 *   3) Repite la comprobación cada 6 h (la TV suele suspenderse en vez de apagarse).
 * ES5 y sin dependencias: el Node de los servicios de Tizen es antiguo.
 */
"use strict";

var https = require("https");
var http = require("http");
var urlMod = require("url");
var fs = require("fs");
var path = require("path");
var os = require("os");
var vm = require("vm");

var REPO = "Umberghost/torbox-tizen";
var CDN = "https://cdn.jsdelivr.net/gh/" + REPO + "@";
var CACHE_FILE = path.join(os.tmpdir(), "faro-service-cache.json");    // {tag, code}
var PINVER_FILE = path.join(os.tmpdir(), "torbox-tizen-pinver.json");   // versión fijada desde el móvil (la escribe el servicio)
var BUNDLED = path.join(__dirname, "service-core.js");
var CHECK_EVERY = 6 * 3600 * 1000;
var NET_TIMEOUT = 15000;

var S = global.__faroSvc = global.__faroSvc || {};    // {tag, pin, loader}: lo lee service-core
S.loader = 2;
var cur = null;      // { tag, code, exports }
var checking = false;

function log(m){ try{ console.log("[faro-loader] " + m); }catch(e){} }

/* ---------- red ---------- */
function get(url, cb, hops){
  var done = false;
  function fin(e, t){ if(!done){ done = true; cb(e, t); } }
  try{
    var o = urlMod.parse(url);
    o.headers = { "User-Agent": "faro-tv-service", "Accept": "application/vnd.github+json, */*" };
    var req = https.get(o, function(res){
      if(res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && (hops || 0) < 4){
        res.resume();
        return get(urlMod.resolve(url, res.headers.location), fin, (hops || 0) + 1);
      }
      if(res.statusCode !== 200){ res.resume(); return fin(new Error("HTTP " + res.statusCode)); }
      var chunks = [];
      res.on("data", function(c){ chunks.push(c); });
      res.on("end", function(){ fin(null, Buffer.concat(chunks).toString("utf8")); });
      res.on("error", fin);
    });
    req.on("error", fin);
    req.setTimeout(NET_TIMEOUT, function(){ try{ req.abort(); }catch(e){} fin(new Error("timeout")); });
  }catch(e){ fin(e); }
}
function ping(cb){
  var done = false;
  function fin(ok){ if(!done){ done = true; cb(ok); } }
  try{
    var req = http.get({ host: "127.0.0.1", port: 8095, path: "/ping" }, function(res){
      var b = "";
      res.on("data", function(c){ b += c; });
      res.on("end", function(){ fin(res.statusCode === 200 && /"ok"\s*:\s*true/.test(b)); });
    });
    req.on("error", function(){ fin(false); });
    req.setTimeout(2000, function(){ try{ req.abort(); }catch(e){} fin(false); });
  }catch(e){ fin(false); }
}

/* ---------- versiones ---------- */
function cmpVer(a, b){
  a = a.replace(/^v/, "").split(".").map(Number); b = b.replace(/^v/, "").split(".").map(Number);
  for(var i = 0; i < 3; i++){ if((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) - (b[i] || 0); }
  return 0;
}
function pinnedTag(){
  try{
    var v = JSON.parse(fs.readFileSync(PINVER_FILE, "utf8")).version;
    return typeof v === "string" && /^v\d+\.\d+\.\d+$/.test(v) ? v : null;
  }catch(e){ return null; }
}
function latestTag(cb){
  var p = pinnedTag();
  if(p) return cb(p);
  get("https://api.github.com/repos/" + REPO + "/tags?per_page=30", function(err, txt){
    if(err){ log("etiquetas: " + err.message); return cb(null); }
    try{
      var list = JSON.parse(txt).map(function(t){ return t.name; })
        .filter(function(n){ return /^v\d+\.\d+\.\d+$/.test(n); })
        .sort(function(a, b){ return cmpVer(b, a); });
      cb(list[0] || null);
    }catch(e){ cb(null); }
  });
}

/* ---------- copias ---------- */
function readCache(){
  try{
    var c = JSON.parse(fs.readFileSync(CACHE_FILE, "utf8"));
    return c && c.tag && c.code ? c : null;
  }catch(e){ return null; }
}
function writeCache(tag, code){
  try{ fs.writeFileSync(CACHE_FILE, JSON.stringify({ tag: tag, code: code })); }catch(e){ log("caché: " + e.message); }
}
function looksLikeService(code){ return typeof code === "string" && /createServer/.test(code) && /8095/.test(code); }
function compiles(code){
  try{ new vm.Script("(function(){" + code + "\n})", "faro-service-check.js"); return true; }
  catch(e){ log("no compila: " + e.message); return false; }
}

/* ---------- ejecución ---------- */
function run(tag, code){
  S.tag = tag === "bundled" ? "" : tag;   // la copia del paquete usa la VERSION propia de service-core
  var mod = { exports: {} };
  var fn = vm.runInThisContext("(function(require, module, exports, __filename, __dirname){" + code + "\n})",
                               "faro-service-" + tag + ".js");
  fn(require, mod, mod.exports, BUNDLED, __dirname);   // el servicio arranca solo al cargarse (start())
  return mod.exports;
}
function stopCur(){
  if(cur && cur.exports && typeof cur.exports.onStop === "function"){
    try{ cur.exports.onStop(); }catch(e){ log("parar: " + e.message); }
  }
}
function startWith(tag, code){
  try{
    cur = { tag: tag, code: code, exports: run(tag, code) };
    log("servicio " + tag + " en marcha");
    return true;
  }catch(e){
    log("fallo al arrancar " + tag + ": " + e.message);
    return false;
  }
}

/* Cambia en caliente a otra versión; si no responde a /ping en ~4 s, vuelve a la anterior */
function swapTo(tag, code, cb){
  var prev = cur;
  stopCur();
  setTimeout(function(){
    if(!startWith(tag, code)){ restore(); return cb(false); }
    var tries = 0;
    (function check(){
      ping(function(ok){
        if(ok) return cb(true);
        if(++tries < 8) return setTimeout(check, 500);
        log(tag + " no responde: vuelvo a " + (prev ? prev.tag : "la copia del paquete"));
        stopCur();
        restore();
        cb(false);
      });
    })();
  }, 300);
  function restore(){
    if(prev) startWith(prev.tag, prev.code);
    else bootLocal(true);
  }
}

function update(){
  if(checking) return;
  checking = true;
  latestTag(function(tag){
    if(!tag || (cur && cur.tag === tag)){ checking = false; return; }
    get(CDN + tag + "/service.js", function(err, code){
      if(err || !looksLikeService(code) || !compiles(code)){
        if(err) log("descarga " + tag + ": " + err.message);
        checking = false;
        return;
      }
      if(cur && cur.code === code){ cur.tag = tag; S.tag = tag; writeCache(tag, code); checking = false; return; }
      swapTo(tag, code, function(ok){
        if(ok){ writeCache(tag, code); log("actualizado a " + tag); }
        checking = false;
      });
    });
  });
}

/* Arranque inmediato con lo que haya en local (caché > paquete) */
function bootLocal(skipCache){
  var c = skipCache ? null : readCache();
  if(c && looksLikeService(c.code) && startWith(c.tag, c.code)) return;
  var code = null;
  try{ code = fs.readFileSync(BUNDLED, "utf8"); }catch(e){ log("sin service-core.js: " + e.message); }
  if(code) startWith("bundled", code);
}

var booted = false;
function boot(){
  if(booted) return;
  booted = true;
  bootLocal(false);
  setTimeout(update, 2000);
  setInterval(update, CHECK_EVERY);
}

/* Ciclo de vida del servicio web de Tizen */
module.exports.onStart = function(){ boot(); };
module.exports.onRequest = function(){};
module.exports.onStop = function(){ stopCur(); };
module.exports.onExit = function(){ stopCur(); };
boot();
