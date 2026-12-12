// @ts-nocheck
// Single-page staff inbox served at /inbox. Staff get a personal link from
// the bot (type "inbox" in a 1:1 chat with the OA); the token in it is kept in
// localStorage and sent as a bearer token. Layout follows the mockup staff
// reviewed: three tabs, three status colours, AI suggestion above the composer.
// Keep the video in a single value in the same KV as the photos.
export const INBOX_VIDEO_MAX = 24_000_000;
export const INBOX_PAGE_HTML = `<!doctype html>
<html lang="th">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover,interactive-widget=resizes-content">
<meta name="theme-color" content="#06b54c">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-title" content="Mama Inbox">
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
<link rel="manifest" href="/inbox/manifest.webmanifest">
<link rel="apple-touch-icon" href="/inbox/icon-180.png">
<link rel="icon" href="/inbox/icon-180.png">
<title>Mama Inbox</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Anuphan:wght@500;600;700&family=IBM+Plex+Sans+Thai:wght@400;500;600&display=swap">
<style>
:root{
  --ground:#e9efea;--surface:#fff;--raised:#f4f7f4;--ink:#16201a;--mute:#66736b;--line:#dfe6e0;
  --green:#06b54c;--green-ink:#fff;--mine:#c9f5d4;--bot:#f1f4f2;--in:#fff;--ai:#e4ecff;--ai-ink:#2d4fb8;
  --wait:#e5484d;--wait-soft:#fde8e8;--human:#2f6fe4;--human-soft:#e3ecff;--ai-dot:#06b54c;--idle:#b7c1ba;
  --display:"Anuphan","Noto Sans Thai",system-ui,sans-serif;--body:"IBM Plex Sans Thai","Noto Sans Thai",system-ui,sans-serif;--r:16px}
@media (prefers-color-scheme:dark){:root{
  --ground:#070a08;--surface:#141a16;--raised:#202923;--ink:#f1f5f2;--mute:#a3b0a8;--line:#2c3630;
  --mine:#1d5c35;--bot:#1a201c;--in:#2e3832;--ai:#1b2747;--ai-ink:#9db4ff;--wait-soft:#3a1a1c;--human-soft:#16264a;--idle:#4a554e;color-scheme:dark}}
*{box-sizing:border-box}html,body{height:100%;margin:0;overflow:hidden;overscroll-behavior:none}[hidden]{display:none!important}
body{background:var(--ground);color:var(--ink);font:16px/1.5 var(--body)}
input,textarea,select{font-size:16px!important}
button{font:inherit;color:inherit;border:0;background:none;cursor:pointer;padding:0}
button:focus-visible,input:focus-visible,textarea:focus-visible{outline:2px solid var(--green);outline-offset:2px}
.phone{position:relative;height:100%;max-width:560px;margin:0 auto;background:var(--surface);overflow:hidden}
.screen{position:absolute;inset:0;display:flex;flex-direction:column;background:var(--surface);transition:transform .25s ease;padding-top:env(safe-area-inset-top,0px)}
.screen.thread{transform:translateX(100%)}
.phone.open .screen.thread{transform:none}.phone.open .screen.home{transform:translateX(-25%)}
@media (prefers-reduced-motion:reduce){.screen{transition:none}}
.phone.drag .screen{transition:none}
.screen.thread{box-shadow:-8px 0 24px rgba(0,0,0,.12)}
.hd{padding:14px 16px 10px;display:flex;align-items:center;gap:12px}
.hd h1{font:700 22px/1.2 var(--display);margin:0;flex:1}
.me{min-width:36px;height:36px;padding:0 8px;border-radius:999px;display:grid;place-items:center;background:var(--green);color:var(--green-ink);font:600 14px var(--display)}
.today{margin:0 16px 10px;padding:12px 14px;border-radius:var(--r);background:var(--raised);display:flex;gap:14px;align-items:center}
.today b{font:700 22px var(--display);font-variant-numeric:tabular-nums}.today small{display:block;color:var(--mute);font-size:12px}
.today .sep{width:1px;align-self:stretch;background:var(--line)}.today .msg{flex:1;font-size:13px;color:var(--mute);text-align:right}
.tabs{display:flex;gap:8px;padding:0 16px 10px}
.tab{padding:8px 15px;border-radius:999px;background:var(--raised);font-weight:500;font-size:15px;display:flex;gap:6px;align-items:center}
.tab.on{background:var(--ink);color:var(--surface)}
.tab .n{font-size:12px;min-width:20px;padding:0 6px;border-radius:999px;background:var(--wait);color:#fff;text-align:center}
.search{margin:0 16px 8px;position:relative}.search input{width:100%;border:1px solid var(--line);background:var(--raised);border-radius:12px;padding:10px 40px 10px 12px;font:inherit;color:var(--ink)}
.search .qx{position:absolute;right:6px;top:50%;transform:translateY(-50%);width:30px;height:30px;border:0;border-radius:999px;background:var(--line);color:var(--ink);font-size:15px;line-height:1;cursor:pointer}
.list{flex:1;overflow-y:auto;padding-bottom:calc(16px + env(safe-area-inset-bottom,0px))}
.row{display:flex;gap:12px;padding:12px 16px;align-items:center;width:100%;text-align:left}
.row:active{background:var(--raised)}
.av{position:relative;width:48px;height:48px;border-radius:50%;flex:none;display:grid;place-items:center;font:600 17px var(--display);color:#fff;background-size:cover;background-position:center}
.av .avp{position:absolute;inset:0;width:100%;height:100%;border-radius:50%;object-fit:cover}
.av i{position:absolute;right:-1px;bottom:-1px;width:14px;height:14px;border-radius:50%;border:2.5px solid var(--surface)}
.mid{flex:1;min-width:0}.top{display:flex;gap:8px;align-items:baseline}
.nm{font:600 16.5px/1.35 var(--display);flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.tm{font-size:13px;color:var(--mute);flex:none;font-variant-numeric:tabular-nums}
.pv{font-size:15px;color:var(--mute);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.pv b{color:var(--ink);font-weight:500}
.chip{display:inline-block;font-size:12.5px;padding:1px 8px;border-radius:999px;font-weight:500;margin-left:6px;white-space:nowrap}
.c-room{background:var(--raised);color:var(--mute)}.c-wait{background:var(--wait-soft);color:var(--wait)}
.c-human{background:var(--human-soft);color:var(--human)}.c-ai{background:var(--ai);color:var(--ai-ink)}
.legend{display:flex;gap:14px;justify-content:center;font-size:13px;color:var(--mute);padding:8px 16px calc(10px + env(safe-area-inset-bottom,0px))}
.legend span{display:flex;gap:6px;align-items:center}.legend i{width:9px;height:9px;border-radius:50%}
.empty{padding:40px 16px;text-align:center;color:var(--mute)}
.th{display:flex;align-items:center;gap:10px;padding:10px 12px;border-bottom:1px solid var(--line)}
.back{width:36px;height:36px;border-radius:50%;font-size:26px;line-height:1;display:grid;place-items:center}
.th .av{width:40px;height:40px;font-size:15px}.th h2{font:700 18px/1.2 var(--display);margin:0}.th p{margin:0;font-size:13.5px;color:var(--mute)}
.facts{display:flex;gap:6px;flex-wrap:wrap;padding:10px 16px;border-bottom:1px solid var(--line);background:var(--raised)}
.fact{font-size:14px;padding:3px 10px;border-radius:999px;background:var(--surface);border:1px solid var(--line)}
.fact.miss{color:var(--mute);border-style:dashed}
.msgs{flex:1;overflow-y:auto;padding:14px 12px;display:flex;flex-direction:column;gap:6px;background:var(--ground)}
.msgwrap{flex:1;min-height:0;position:relative;display:flex;flex-direction:column}
.newpill{position:absolute;left:50%;bottom:10px;transform:translateX(-50%);border:0;border-radius:999px;padding:7px 14px;background:var(--human,#2f9e5b);color:#fff;font:inherit;font-size:13px;box-shadow:0 2px 8px rgba(0,0,0,.2)}
.olderload{text-align:center;font-size:12px;color:var(--muted,#888);padding:4px 0}
.day{align-self:center;font-size:13px;color:var(--mute);background:var(--surface);padding:2px 10px;border-radius:999px;margin:4px 0}
.b{max-width:80%;padding:9px 13px;border-radius:18px;white-space:pre-wrap;word-break:break-word;font-size:16.5px;line-height:1.5}
.b .w{display:block;font-size:12.5px;font-weight:600;color:var(--mute);margin-bottom:1px}
.in{align-self:flex-start;background:var(--in);border-top-left-radius:6px;box-shadow:0 1px 2px rgba(0,0,0,.12)}
.out{align-self:flex-end;background:var(--bot);border:1px solid var(--line);color:var(--mute);font-size:15px;border-top-right-radius:6px}.out.ai,.out.mine{border:0;color:var(--ink);font-size:16.5px}.out.ai{background:var(--ai)}.out.mine{background:var(--mine)}
.b img{max-width:100%;border-radius:10px;display:block}
.b>img,.b>a>img{width:auto;max-width:min(100%,240px);max-height:320px;object-fit:contain}
.b .gone{display:inline-block;font-size:14px;color:var(--mute)}
.b.rich{background:transparent;padding:0;box-shadow:none;max-width:100%;border:0;color:var(--ink)}
.qt{display:flex;gap:8px;align-items:center;border-left:3px solid var(--mute);background:rgba(127,127,127,.12);border-radius:8px;padding:5px 8px;margin:2px 0 6px;font-size:14px;color:var(--mute);max-width:260px}
.qt img{width:40px;height:40px;object-fit:cover;border-radius:6px;flex:0 0 auto}
.qt span{overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;white-space:normal}
.pb{font-size:14.5px;color:var(--mute)}
.rrow{display:flex;align-items:flex-end;gap:6px;width:100%}.rrow.ro{justify-content:flex-end}.rrow>.b{align-self:auto}
.side{flex:0 0 auto;min-width:34px;display:flex;justify-content:center;padding-bottom:2px}
.side .tm{font-size:12px;color:var(--mute);white-space:nowrap}
.rp{display:none;background:var(--raised);border:1px solid var(--line);color:var(--ink);border-radius:999px;font-size:13px;line-height:1;padding:6px 9px;cursor:pointer}
@media (hover:hover){.rrow:hover .side .rp{display:block}.rrow:hover .side .tm{display:none}}
.rrow.sel .side .rp{display:block}.rrow.sel .side .tm{display:none}
.replybar{display:flex;align-items:center;gap:8px;padding:6px 12px;font-size:13px;color:var(--mute);border-top:1px solid var(--line)}
.replybar span{flex:1;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}.replybar button{background:none;border:0;font-size:16px;color:var(--mute);cursor:pointer}
.fx-scroll{display:flex;gap:8px;overflow-x:auto;padding:2px 0 4px;scroll-snap-type:x mandatory;-webkit-overflow-scrolling:touch}
.fx-scroll+.fx-scroll,.fx-text+.fx-scroll,.fx-scroll+.fx-text,.fx-text+.fx-text,.fx-photo{margin-top:6px}
.fx-bubble{flex:0 0 auto;max-width:82vw;background:#fff;color:#111;border-radius:14px;overflow:hidden;scroll-snap-align:start;box-shadow:0 1px 3px rgba(0,0,0,.15);display:flex;flex-direction:column}
.fx-hero img.fx-img{border-radius:0}.fx-img{display:block;max-width:100%;border-radius:0}
.fx-t{line-height:1.4;min-width:0}.fx-box{min-width:0}
.fx-btn{border-radius:8px;padding:10px 8px;text-align:center;font-size:14px;font-weight:600}
.fx-tbtn{border-top:1px solid #e5e5e5;padding:11px;text-align:center;color:#42659a;font-size:14px}
.fx-text{background:var(--raised);color:var(--ink);border-radius:14px;padding:8px 12px;white-space:pre-wrap;display:inline-block}
.fx-photo{max-width:240px;max-height:320px;object-fit:contain;border-radius:12px;display:block}
.b .fx-photo{width:240px;max-width:100%;height:auto}.b.out .fx-photo{margin-left:auto}
.fx-video{display:block;width:240px;max-width:100%;max-height:320px;border-radius:12px;margin-top:6px;background:#000}
.b.out .fx-video{margin-left:auto}
.stk{max-width:120px;padding:2px}.stk img{width:110px;height:auto;display:block}
.stk.in{background:none;border:0}.stk.out{background:none}
.hold{display:flex;align-items:center;gap:10px;padding:8px 12px 8px 16px;font-size:14.5px;border-top:1px solid var(--line)}
.hold .st{flex:1;display:flex;align-items:center;gap:8px;min-width:0}.hold .st i{width:9px;height:9px;border-radius:50%;flex:none}
.hold button{padding:6px 12px;border-radius:999px;font-weight:600;font-size:13px;flex:none}
.suggest{margin:8px 12px 0;padding:10px 12px;border-radius:14px;background:var(--ai);border:1px solid color-mix(in srgb,var(--ai-ink) 25%,transparent)}
.suggest .lbl{font-size:13.5px;color:var(--ai-ink);font-weight:600;display:flex;justify-content:space-between;gap:8px}
.suggest p{margin:4px 0 8px;font-size:16px;line-height:1.45;white-space:pre-wrap;display:-webkit-box;-webkit-line-clamp:4;-webkit-box-orient:vertical;overflow:hidden}
/* A long draft used to take the whole thread and push the composer off the phone screen:
   four lines by default, tap to read the rest inside a scroll box capped at a quarter of the screen. */
.suggest.open p{display:block;-webkit-line-clamp:unset;max-height:24vh;max-height:24dvh;overflow-y:auto}
.suggest .smore{font-size:12px;color:var(--ai-ink);font-weight:600;margin:-4px 0 8px;display:none}
.suggest.long .smore{display:block}
.acts{display:flex;gap:8px}.btn{padding:9px 18px;border-radius:999px;font-weight:600;font-size:15px;background:var(--surface)}
.btn.go{background:var(--green);color:var(--green-ink)}
.quick{display:flex;gap:8px;overflow-x:auto;padding:10px 12px 4px;scrollbar-width:none}
.quick button{white-space:nowrap;padding:6px 12px;border-radius:999px;border:1px solid var(--line);font-size:13px;background:var(--surface)}
.quick button.arm{background:var(--green);color:var(--green-ink);border-color:var(--green)}
.quick[hidden]{display:none}
.quick .qi{margin-right:4px}
.qkbtn{font-size:24px;font-weight:300}.qkbtn.on{background:var(--green);color:var(--green-ink)}
@media (max-width:767px){
.quick{display:grid;grid-template-columns:repeat(4,1fr);gap:6px 4px;overflow:visible;padding:12px 8px 8px;border-top:1px solid var(--line);background:var(--surface)}
.quick button{white-space:normal;border:0;background:none;border-radius:12px;padding:6px 2px;display:flex;flex-direction:column;align-items:center;gap:4px;font-size:13px;line-height:1.25;color:var(--muted,inherit)}
.quick .qi{display:grid;place-items:center;width:48px;height:48px;border-radius:14px;background:var(--raised);font-size:24px}
.quick button.arm{background:var(--green-soft,rgba(6,181,76,.18));color:inherit}
}
.compose{display:flex;gap:8px;align-items:flex-end;padding:8px 12px calc(10px + env(safe-area-inset-bottom,0px))}
.compose textarea{flex:1;resize:none;border:1px solid var(--line);border-radius:20px;padding:9px 14px;font:inherit;background:var(--raised);color:var(--ink);max-height:120px}
.send{width:42px;height:42px;border-radius:50%;background:var(--green);color:var(--green-ink);font-size:18px;display:grid;place-items:center;flex:none}
.send:disabled{opacity:.5}
/* Keyboard up (phone.kb, set from visualViewport): the phone is sized to the
   area above the keyboard, so drop everything but the header, the latest
   messages, a one-line AI suggestion and the composer. */
.phone.kb .facts,.phone.kb .hold,.phone.kb .quick,.phone.kb .stkpanel,.phone.kb .closed{display:none!important}
.phone.kb .th{padding:4px 10px}.phone.kb .th .av,.phone.kb .th p,.phone.kb .endbtn{display:none}
.phone.kb .th h2{font-size:15px}.phone.kb .back{width:30px;height:30px}
.phone.kb .msgs{padding:8px 10px}
.phone.kb .suggest{margin:4px 8px 0;padding:6px 8px 6px 10px;display:flex;align-items:center;gap:8px}
.phone.kb .suggest .lbl,.phone.kb .suggest .smore{display:none!important}
.phone.kb .suggest p{flex:1;min-width:0;margin:0;font-size:13px;line-height:1.35;white-space:normal;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.phone.kb .suggest p::before{content:"✨ ";}
.phone.kb .suggest .acts{flex:none;gap:4px}.phone.kb .suggest .btn{padding:6px 10px;font-size:13px}
.phone.kb .compose{padding:6px 8px}.phone.kb .compose .stkbtn{display:none}
/* Sending feels instant, like Messages on iPhone: the bubble rises from the
   composer on a spring the moment Send is tapped, while the request runs. */
.send,.stkbtn{transition:transform .18s cubic-bezier(.3,.7,.4,1)}
.send:active,.stkbtn:active{transform:scale(.86)}
.send.pop{animation:sendpop .32s cubic-bezier(.34,1.56,.64,1)}
@keyframes sendpop{0%{transform:scale(.86)}100%{transform:scale(1)}}
.rrow.pend>.b{transform-origin:100% 100%;animation:rise .42s cubic-bezier(.34,1.4,.64,1) both}.rrow.pend.placed>.b{animation:none}
@keyframes rise{0%{opacity:0;transform:translateY(28px) scale(.86)}60%{opacity:1}100%{opacity:1;transform:none}}
.rrow.pend .side .tm{color:var(--mute)}
.rrow.pend>.b{transition:opacity .25s}.rrow.pend.wait>.b{opacity:.72}
.rrow.pend.fail>.b{outline:1.5px solid #e5484d;opacity:1}
.rrow.pend.fail .side .tm{color:#e5484d;white-space:normal;text-align:right;max-width:90px;cursor:pointer}
.suggest.gone{animation:fadeout .2s ease forwards}
@keyframes fadeout{to{opacity:0;transform:translateY(6px)}}
@media (prefers-reduced-motion:reduce){.rrow.pend>.b,.send.pop{animation:none}.send:active,.stkbtn:active{transform:none}}
.stkbtn{width:42px;height:42px;border-radius:50%;background:var(--raised);font-size:20px;display:grid;place-items:center;flex:none;border:0;cursor:pointer}
.stkpanel{border-top:1px solid var(--line);background:var(--surface)}
.stktabs{display:flex;gap:4px;overflow-x:auto;padding:6px 8px}
.stktabs button{flex:none;border:0;background:none;border-radius:8px;padding:2px;opacity:.55;cursor:pointer}.stktabs button.on{opacity:1;background:var(--raised)}
.stktabs img{width:34px;height:34px;object-fit:contain;display:block}
.stkgrid{display:grid;grid-template-columns:repeat(4,1fr);gap:4px;max-height:220px;overflow-y:auto;padding:4px 8px 8px}
.stkgrid button{border:0;background:none;border-radius:10px;padding:4px;cursor:pointer}.stkgrid button.arm{background:var(--green-soft,rgba(6,181,76,.18))}
.stkgrid img{width:100%;aspect-ratio:1;object-fit:contain;display:block}
.endbtn{padding:6px 12px;border-radius:999px;font-weight:600;font-size:13px;background:var(--raised);flex:none}
.closed{display:flex;gap:10px;align-items:center;padding:8px 16px;font-size:14.5px;background:var(--raised);border-bottom:1px solid var(--line);color:var(--mute)}
.closed span{flex:1}.closed button{padding:5px 12px;border-radius:999px;background:var(--surface);font-weight:600;font-size:13px;color:var(--ink)}
.row.dim{opacity:.6}.c-closed{background:var(--raised);color:var(--mute)}
.more{display:block;margin:4px auto 0;padding:8px 14px;border-radius:999px;font-size:13px;color:var(--mute);background:var(--raised)}
.sheet{position:absolute;inset:0;z-index:30;background:rgba(0,0,0,.35);display:flex;align-items:flex-end}
.sheet .pane{width:100%;max-height:85%;overflow-y:auto;background:var(--surface);border-radius:20px 20px 0 0;padding:16px 16px calc(16px + env(safe-area-inset-bottom,0px))}
.pane h3{font:600 17px var(--display);margin:0 0 4px}.pane p.hint{margin:0 0 12px;font-size:13px;color:var(--mute)}
.opt{display:flex;gap:12px;align-items:flex-start;width:100%;text-align:left;padding:12px;border-radius:14px;background:var(--raised);margin-bottom:8px}
.opt b{display:block;font-weight:600}.opt small{color:var(--mute);font-size:12.5px}.opt .ic{font-size:20px;line-height:1.3}
.sc{display:flex;gap:10px;align-items:center;padding:10px 0;border-bottom:1px solid var(--line)}
.sc .t{flex:1;min-width:0}.sc .t small{display:block;color:var(--mute);font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.sc button{flex:none;min-width:44px;min-height:44px;padding:5px 10px;border-radius:999px;background:var(--raised);font-size:13px;
  touch-action:manipulation;-webkit-user-select:none;user-select:none;-webkit-touch-callout:none}
.form{display:grid;gap:8px;margin-top:12px}.form input,.form select,.form textarea{width:100%;font:inherit;border:1px solid var(--line);border-radius:10px;padding:9px 11px;background:var(--raised);color:var(--ink)}
.toast{position:absolute;left:50%;bottom:150px;z-index:20;transform:translate(-50%,20px);opacity:0;transition:.25s;background:var(--ink);color:var(--surface);
  padding:10px 16px;border-radius:999px;font-size:15px;font-weight:500;white-space:nowrap;pointer-events:none}
.toast.show{opacity:1;transform:translate(-50%,0)}
</style>
</head>
<body>
<div class="phone" id="phone">
  <section class="screen home">
    <div class="hd"><h1>แชทลูกค้า</h1><div class="me" id="me"></div></div>
    <div class="today" id="today">
      <div><b id="sChats">–</b><small>แชทที่คนตอบวันนี้</small></div>
      <div class="sep"></div>
      <div><b id="sAvg">–</b><small>ตอบเร็วเฉลี่ย</small></div>
      <div class="msg" id="sAi"></div>
    </div>
    <div class="tabs" id="tabs">
      <button class="tab on" data-f="waiting">รอตอบ <span class="n" id="waitN" hidden></span></button>
      <button class="tab" data-f="lead">ลูกค้าใหม่</button>
      <button class="tab" data-f="tenant">ผู้เช่า</button>
    </div>
    <div class="search"><input id="q" placeholder="ค้นหาชื่อ ห้อง หรือข้อความ" autocomplete="off"><button class="qx" id="qx" type="button" title="ล้างคำค้น" aria-label="ล้างคำค้น" hidden>✕</button></div>
    <div class="list" id="list"></div>
    <div class="legend"><span><i style="background:var(--wait)"></i>รอตอบ</span><span><i style="background:var(--ai-dot)"></i>AI ดูแล</span><span><i style="background:var(--human)"></i>คนดูแล</span></div>
  </section>
  <section class="screen thread">
    <div class="th">
      <button class="back" id="back" aria-label="กลับ">‹</button>
      <div class="av" id="tav"></div>
      <div style="flex:1;min-width:0"><h2 id="tname"></h2><p id="tsub"></p></div>
      <button class="endbtn" id="endbtn">จบแชท</button>
    </div>
    <div class="closed" id="closedbar" hidden><span id="closedtxt"></span><button id="reopen">เปิดแชทอีกครั้ง</button></div>
    <div class="facts" id="facts" hidden></div>
    <div class="msgwrap"><div class="msgs" id="msgs"></div><button class="newpill" id="newpill" hidden>ข้อความใหม่ ↓</button></div>
    <div class="hold"><div class="st" id="hst"></div><button id="hbtn"></button></div>
    <div id="sugg"></div>
        <div class="replybar" id="replybar" hidden><span id="replytxt"></span><button id="replyx" aria-label="ยกเลิกการตอบกลับ">✕</button></div>
    <div class="quick" id="quick" hidden></div>
    <div class="stkpanel" id="stkpanel" hidden><div class="stktabs" id="stktabs"></div><div class="stkgrid" id="stkgrid"></div></div>
    <div class="compose">
      <button class="stkbtn qkbtn" id="qkbtn" aria-label="ข้อความลัด">+</button>
      <button class="stkbtn" id="stkbtn" aria-label="สติกเกอร์">😊</button>
      <button class="stkbtn" id="photobtn" aria-label="แนบรูปหรือวิดีโอ" title="แนบรูปหรือวิดีโอ">📎</button>
      <input type="file" id="photofile" accept="image/*,video/*,.mp4" hidden>
      <textarea id="text" rows="1" placeholder="พิมพ์ตอบลูกค้า"></textarea>
      <button class="send" id="send" aria-label="ส่ง">➤</button>
    </div>
  </section>
  <div class="sheet" id="endsheet" hidden><div class="pane">
    <h3>จบแชทนี้</h3><p class="hint">แชทจะออกจากรอตอบ ไม่ต้องตอบทุกแชท</p>
    <button class="opt" data-st="closed" data-r="done"><span class="ic">✅</span><span><b>ตอบครบแล้ว</b><small>ลูกค้าพิมพ์มาใหม่ แชทจะกลับมารอตอบ</small></span></button>
    <button class="opt" data-st="closed" data-r="unfit"><span class="ic">🚫</span><span><b>ไม่ผ่านเกณฑ์</b><small>ไม่ตอบต่อ ลูกค้าพิมพ์มาใหม่จะกลับมาให้เห็น</small></span></button>
    <button class="opt" data-st="closed" data-r="skip"><span class="ic">💤</span><span><b>ไม่ต้องตอบ</b><small>เช่น ขอบคุณ/สติกเกอร์ ลูกค้าพิมพ์มาใหม่จะกลับมา</small></span></button>
    <button class="opt" data-st="muted" data-r="mute"><span class="ic">🔕</span><span><b>ซ่อนถาวร</b><small>ไม่ขึ้นอีกแม้ลูกค้าพิมพ์มา และ AI จะไม่ตอบคนนี้</small></span></button>
    <button class="opt" id="endcancel" style="justify-content:center"><b>ยกเลิก</b></button>
  </div></div>
  <div class="sheet" id="photosheet" hidden><div class="pane">
    <h3 id="phototitle">ส่งรูปนี้ให้ลูกค้า</h3><p class="hint">ส่งแล้วแก้หรือลบไม่ได้ · Enter = ส่ง</p>
    <img id="photoprev" alt="ภาพตัวอย่าง" style="display:block;max-width:100%;max-height:50vh;margin:0 auto 12px;border-radius:12px">
    <div class="acts"><button class="btn go" id="photosend">ส่งรูป</button><button class="btn" id="photocancel" style="margin-left:auto">ยกเลิก</button></div>
  </div></div>
  <div class="sheet" id="scsheet" hidden><div class="pane">
    <h3>ปุ่มด่วน</h3><p class="hint">ทุกคนในทีมเห็นชุดเดียวกัน ข้อความจะขึ้นในช่องพิมพ์ให้แก้ก่อนส่ง ส่วนรูปและการ์ดส่งทันที</p>
    <div id="sclist"></div>
    <div class="form" id="scform">
      <input id="scLabel" placeholder="ชื่อปุ่ม เช่น 🔗 ลิงก์จอง" maxlength="40">
      <select id="scKind"><option value="text">ข้อความ</option><option value="image">รูป (ลิงก์ .jpg/.png)</option><option value="roomcard">การ์ดรูปห้อง</option></select>
      <textarea id="scBody" rows="5" placeholder="ข้อความ หรือ ลิงก์รูป https://…jpg"></textarea>
      <div class="acts"><button class="btn go" id="scSave">บันทึก</button><button class="btn" id="scNew">ล้างฟอร์ม</button><button class="btn" id="scClose" style="margin-left:auto">ปิด</button></div>
    </div>
  </div></div>
  <div class="toast" id="toast"></div>
</div>
<script>
const qs = new URLSearchParams(location.search);
try { if (qs.get('t')) { localStorage.setItem('inboxToken', qs.get('t')); history.replaceState(null, '', location.pathname); } } catch (_) {}
let token = ''; try { token = localStorage.getItem('inboxToken') || ''; } catch (_) {}
let filter = 'waiting', current = null, lastSig = '', thread = null, myName = '';
// Every message seen in the open chat: the server returns the latest 60, and
// older pages are fetched as the user scrolls up. Kept across polls so the
// history the user scrolled to does not vanish on the next refresh.
let seen = new Map(), olderMore = false, loadingOlder = false, deferred = null;
const COLORS = ['#2f9e5b','#d9822b','#7a5af5','#d64f7a','#2a8fbd','#8a6d3b'];
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s || '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const colorOf = (u) => COLORS[[...u].reduce((a, c) => a + c.charCodeAt(0), 0) % COLORS.length];
const initial = (name, u) => (name || u).trim().slice(0, 1).toUpperCase();
const t2 = (ms) => { const d = new Date(ms), n = new Date(); return d.toDateString() === n.toDateString()
  ? d.toLocaleTimeString('th-TH', { hour: '2-digit', minute: '2-digit' }) : d.toLocaleDateString('th-TH', { day: 'numeric', month: 'short' }); };
const mins = (m) => m < 60 ? m + ' นาที' : Math.floor(m / 60) + ' ชม.';
async function api(path, opt = {}) {
  const headers = { ...(opt.headers || {}), Authorization: 'Bearer ' + token };
  if (!(opt.body instanceof FormData)) headers['content-type'] = 'application/json';
  const res = await fetch(path, { ...opt, headers });
  if (res.status === 401) { try { localStorage.removeItem('inboxToken'); } catch (_) {} showLogin('การเข้าสู่ระบบหมดอายุ'); throw new Error('auth'); }
  return res.json();
}
function toast(t) { const el = $('toast'); el.textContent = t; el.classList.add('show'); clearTimeout(el._t); el._t = setTimeout(() => el.classList.remove('show'), 2200); }
function state(c) { if (c.status === 'muted') return 'idle'; if (c.waiting) return 'wait'; if (c.human) return 'human'; return c.type === 'NON_TENANT' ? 'ai' : 'idle'; }
// LINE keeps photos for a limited time; older ones were never copied.
function imgGone(img) {
  const a = img.closest('a') || img;
  const s = document.createElement('span');
  s.className = 'gone';
  s.textContent = '🖼 รูปนี้หมดอายุใน LINE แล้ว (ส่งมานานเกินไป)';
  a.replaceWith(s);
}
window.imgGone = imgGone;
const DOT = { wait: 'var(--wait)', ai: 'var(--ai-dot)', human: 'var(--human)', idle: 'var(--idle)' };
function chipFor(c) {
  const s = state(c);
  if (s === 'wait') return '<span class="chip c-wait">รอ ' + mins(c.waitedMin) + '</span>';
  if (s === 'human') return '<span class="chip c-human">' + esc(c.human) + ' ดูแล</span>';
  if (s === 'ai') return '<span class="chip c-ai">AI ดูแล</span>';
  return '';
}
function stickerImg(text) {
  const m = /^\\(sticker\\s+(\\d+)\\/(\\d+)/.exec(text || '');
  return m ? 'https://stickershop.line-scdn.net/stickershop/v1/sticker/' + m[2] + '/android/sticker.png' : '';
}
function preview(c) {
  const who = c.author && c.author !== 'customer' ? (c.author.startsWith('staff:') ? c.author.slice(6) : c.author === 'ai' ? 'AI' : 'บอท') + ': ' : '';
  const body = stickerImg(c.text) ? 'ส่งสติกเกอร์' : c.text;
  return c.waiting ? '<b>' + esc(body) + '</b>' : esc(who + body);
}
// A dead picture URL removes itself so the initial underneath shows.
function avImg(pic) { return pic ? '<img class="avp" src="' + esc(pic) + '" alt="" onerror="this.remove()">' : ''; }
async function loadList() {
  const d = await api('/inbox/api/chats?f=' + filter + '&q=' + encodeURIComponent($('q').value));
  $('waitN').textContent = d.waitingCount; $('waitN').hidden = !d.waitingCount;
  $('list').innerHTML = d.chats.length ? d.chats.map((c) => {
    const st = state(c);
    const av = '<div class="av" style="background:' + colorOf(c.u) + '">' + esc(initial(c.name, c.u)) + avImg(c.pic);
    const closed = c.status && c.status !== 'open';
    return '<button class="row' + (closed ? ' dim' : '') + '" data-u="' + c.u + '">' + av + '<i style="background:' + DOT[st] + '"></i></div>' +
      '<div class="mid"><div class="top"><span class="nm">' + esc(c.name || 'ลูกค้า') + (c.room ? '<span class="chip c-room">' + esc(c.room) + '</span>' : '') + (closed ? '<span class="chip c-closed">' + esc(c.statusReason || 'ปิดแล้ว') + '</span>' : chipFor(c)) +
      '</span><span class="tm">' + t2(c.at) + '</span></div><div class="pv">' + preview(c) + '</div></div></button>';
  }).join('') : '<div class="empty">' + (filter === 'waiting' ? 'ไม่มีแชทรอตอบ เยี่ยมมาก 🎉' : 'ไม่มีแชท') + '</div>';
  $('list').insertAdjacentHTML('beforeend', filter === 'closed'
    ? '<button class="more" id="moreBtn" data-f="waiting">‹ กลับไปแชทที่รอตอบ</button>'
    : '<button class="more" id="moreBtn" data-f="closed">ดูแชทที่จบ/ซ่อนไว้</button>');
}
async function loadMe() {
  const d = await api('/inbox/api/me');
  myName = d.name || ''; $('me').textContent = myName;
  const t = d.today || {};
  $('sChats').textContent = t.staffChats ?? 0;
  $('sAvg').textContent = t.avgMin ? t.avgMin + ' น.' : '–';
  $('sAi').textContent = t.aiChats ? 'AI ช่วยตอบ ' + t.aiChats + ' แชท' : (t.myChats ? 'คุณตอบ ' + t.myChats + ' แชท' : '');
}
const FACTS = [['job', (v) => v, 'อาชีพ ?'], ['move_in', (v) => 'เข้าอยู่ ' + v, 'เข้าอยู่ ?'], ['people', (v) => v + ' คน', 'จำนวนคน ?'],
  ['pets', (v) => v === true || v === 'ใช่' ? 'มีสัตว์เลี้ยง' : 'ไม่มีสัตว์เลี้ยง', 'สัตว์เลี้ยง ?'], ['contract_months', (v) => 'สัญญา ' + v + ' เดือน', ''],
  ['gender', (v) => v === 'female' ? 'ผู้หญิง (เดาจากคำพิมพ์)' : 'ผู้ชาย (เดาจากคำพิมพ์)', 'เพศ ?']];
// LINE flex / template messages drawn the way the customer sees them, from
// the JSON the bot sent. Covers the parts our cards use; anything else falls
// back to its alt text.
const FX_SIZE = { xxs: 10, xs: 11, sm: 13, md: 14, lg: 16, xl: 18, xxl: 21, '3xl': 26, '4xl': 32, '5xl': 40 };
const FX_GAP = { none: 0, xs: 2, sm: 4, md: 8, lg: 12, xl: 16, xxl: 20 };
const fxPx = (v, map) => v == null ? '' : (map && map[v] != null ? map[v] + 'px' : String(v));
const fxSafe = (u) => /^https:[/][/]/.test(String(u || '')) ? esc(u) : '';
function fxStyle(n, parent) {
  const s = [];
  // A fixed width wins over LINE's default of sharing a row equally.
  if (n.width) s.push('flex:0 0 auto');
  else if (n.flex != null) s.push('flex:' + n.flex + ' ' + (n.flex ? 1 : 0) + ' ' + (n.flex ? '0' : 'auto'));
  else if ((parent === 'horizontal' || parent === 'baseline') && n.type !== 'icon') s.push('flex:1 1 0');
  const m = n.margin != null ? fxPx(n.margin, FX_GAP) : '';
  if (m) s.push((parent === 'horizontal' || parent === 'baseline' ? 'margin-left:' : 'margin-top:') + m);
  if (n.backgroundColor) s.push('background:' + n.backgroundColor);
  ['paddingAll', 'paddingTop', 'paddingBottom', 'paddingStart', 'paddingEnd'].forEach((k) => {
    if (n[k] == null) return;
    const css = { paddingAll: 'padding', paddingTop: 'padding-top', paddingBottom: 'padding-bottom', paddingStart: 'padding-left', paddingEnd: 'padding-right' }[k];
    s.push(css + ':' + fxPx(n[k], FX_GAP));
  });
  if (n.cornerRadius) s.push('border-radius:' + fxPx(n.cornerRadius, FX_GAP) + ';overflow:hidden');
  if (n.width) s.push('width:' + n.width); if (n.height) s.push('height:' + n.height);
  if (n.borderWidth && n.borderColor) s.push('border:' + fxPx(n.borderWidth, { light: 1, normal: 1, medium: 2, 'semi-bold': 3, bold: 4 }) + ' solid ' + n.borderColor);
  return s.join(';');
}
function fxNode(n, parent) {
  if (!n || typeof n !== 'object') return '';
  const st = fxStyle(n, parent);
  if (n.type === 'box') {
    const dir = n.layout === 'vertical' ? 'column' : 'row';
    const gap = n.spacing ? 'gap:' + fxPx(n.spacing, FX_GAP) + ';' : '';
    const al = n.layout === 'baseline' ? 'align-items:baseline;' : (n.justifyContent ? 'justify-content:' + n.justifyContent + ';' : '') + (n.alignItems ? 'align-items:' + n.alignItems + ';' : '');
    return '<div class="fx-box" style="display:flex;flex-direction:' + dir + ';' + gap + al + st + '">' +
      (n.contents || []).map((c) => fxNode(c, n.layout)).join('') + '</div>';
  }
  if (n.type === 'text') {
    const t = Array.isArray(n.contents) && n.contents.length
      ? n.contents.map((sp) => '<span style="' + (sp.color ? 'color:' + sp.color + ';' : '') + (sp.weight === 'bold' ? 'font-weight:700;' : '') + (sp.size ? 'font-size:' + fxPx(sp.size, FX_SIZE) + ';' : '') + '">' + esc(sp.text) + '</span>').join('')
      : esc(n.text);
    return '<div class="fx-t" style="font-size:' + (fxPx(n.size || 'md', FX_SIZE)) + ';' + (n.weight === 'bold' ? 'font-weight:700;' : '') +
      (n.color ? 'color:' + n.color + ';' : '') + (n.align ? 'text-align:' + ({ start: 'left', end: 'right' }[n.align] || n.align) + ';' : '') +
      (n.wrap ? 'white-space:pre-wrap;' : 'white-space:nowrap;overflow:hidden;text-overflow:ellipsis;') + (n.decoration === 'line-through' ? 'text-decoration:line-through;' : '') + st + '">' + t + '</div>';
  }
  if (n.type === 'image') {
    const ar = String(n.aspectRatio || '1:1').split(':');
    const w = { xxs: '40px', xs: '60px', sm: '80px', md: '100px', lg: '120px', xl: '140px', xxl: '160px', full: '100%' }[n.size || 'md'] || n.size;
    return '<div style="' + st + ';display:flex;justify-content:' + ({ start: 'flex-start', end: 'flex-end' }[n.align] || 'center') + '"><img class="fx-img" loading="lazy" src="' + fxSafe(n.url) +
      '" style="width:' + w + ';aspect-ratio:' + ar[0] + '/' + (ar[1] || ar[0]) + ';object-fit:' + (n.aspectMode === 'cover' ? 'cover' : 'contain') + (n.backgroundColor ? ';background:' + n.backgroundColor : '') + '" alt=""></div>';
  }
  if (n.type === 'icon') return '<img src="' + fxSafe(n.url) + '" style="width:' + fxPx(n.size || 'md', FX_SIZE) + ';height:auto;' + st + '" alt="">';
  if (n.type === 'button') {
    const a = n.action || {};
    const prim = n.style === 'primary', sec = n.style === 'secondary';
    const bg = prim ? (n.color || '#17c950') : sec ? (n.color || '#dcdfe5') : 'transparent';
    const fg = prim ? '#fff' : (sec ? '#111' : (n.color || '#42659a'));
    return '<div class="fx-btn" title="' + esc(a.uri || a.data || a.text || '') + '" style="background:' + bg + ';color:' + fg + ';' + (n.height === 'sm' ? 'padding:6px;' : '') + st + '">' + esc(a.label || '') + '</div>';
  }
  if (n.type === 'separator') return '<div style="border-top:1px solid ' + (n.color || 'var(--line)') + ';' + st + '"></div>';
  if (n.type === 'spacer') return '<div style="height:' + fxPx(n.size || 'md', FX_GAP) + '"></div>';
  if (n.type === 'filler') return '<div style="flex:1"></div>';
  return '';
}
function fxBubble(b) {
  if (!b || b.type !== 'bubble') return '';
  const sty = b.styles || {};
  // The padding belongs to the block's own box so its background fills the edge, as in LINE.
  const part = (k, pad) => b[k] ? '<div class="fx-' + k + '" style="' + ((sty[k] && sty[k].backgroundColor) ? 'background:' + sty[k].backgroundColor : '') + '">' +
    fxNode(Object.assign({}, b[k], pad && b[k].paddingAll == null ? { paddingAll: '16px' } : {})) + '</div>' : '';
  const w = { nano: 120, micro: 160, deca: 220, hecto: 241, kilo: 260, mega: 300, giga: 340 }[b.size || 'mega'] || 300;
  return '<div class="fx-bubble" style="width:' + w + 'px">' + part('header', true) + part('hero', false) + part('body', true) + part('footer', true) + '</div>';
}
function richHtml(list) {
  if (!Array.isArray(list)) return '';
  return list.map((m) => {
    if (!m) return '';
    if (m.type === 'text') return '<div class="fx-text">' + esc(m.text) + '</div>';
    if (m.type === 'image') return '<img class="fx-photo" src="' + fxSafe(m.previewImageUrl || m.originalContentUrl) + '" alt="รูป">';
    if (m.type === 'video') return '<video class="fx-video" controls playsinline preload="none" src="' + fxSafe(m.originalContentUrl) + '" poster="' + fxSafe(m.previewImageUrl) + '"></video>';
    if (m.type === 'sticker') return '';
    if (m.type === 'flex') {
      const c = m.contents || {};
      const inner = c.type === 'carousel' ? (c.contents || []).map(fxBubble).join('') : fxBubble(c);
      return inner ? '<div class="fx-scroll">' + inner + '</div>' : '<div class="fx-text">' + esc(m.altText) + '</div>';
    }
    if (m.type === 'template') {
      const t = m.template || {};
      const card = (col) => '<div class="fx-bubble" style="width:260px">' +
        (col.thumbnailImageUrl ? '<img class="fx-img" style="width:100%;aspect-ratio:1.51/1;object-fit:cover" src="' + fxSafe(col.thumbnailImageUrl) + '" alt="">' : '') +
        '<div style="padding:12px 14px">' + (col.title ? '<div class="fx-t" style="font-weight:700">' + esc(col.title) + '</div>' : '') +
        '<div class="fx-t" style="white-space:pre-wrap;font-size:13px;color:#555">' + esc(col.text) + '</div></div>' +
        (col.actions || []).map((a) => '<div class="fx-tbtn">' + esc(a.label) + '</div>').join('') + '</div>';
      if (t.type === 'carousel') return '<div class="fx-scroll">' + (t.columns || []).map(card).join('') + '</div>';
      if (t.type === 'confirm') return '<div class="fx-scroll">' + card({ text: t.text, actions: t.actions }) + '</div>';
      if (t.type === 'image_carousel') return '<div class="fx-scroll">' + (t.columns || []).map((c) => '<img class="fx-img" style="width:160px;border-radius:12px" src="' + fxSafe(c.imageUrl) + '" alt="">').join('') + '</div>';
      return '<div class="fx-scroll">' + card(t) + '</div>';
    }
    return m.altText ? '<div class="fx-text">' + esc(m.altText) + '</div>' : '';
  }).join('');
}
// Older booking pushes from Apps Script were logged as a text summary
// "[การ์ด] question" plus a "[ปุ่ม: a / b]" line; draw them as the card they were.
function summaryCard(text) {
  const mm = /^\\[การ์ด\\] ([\\s\\S]*?)(?:\\n\\[ปุ่ม: ([^\\]]*)\\])?$/.exec(String(text || ''));
  if (!mm) return '';
  const acts = (mm[2] || '').split(' / ').filter(Boolean).map((label) => ({ label }));
  return richHtml([{ type: 'template', template: { type: 'buttons', text: mm[1], actions: acts } }]);
}
// A tapped button arrives as its postback data. Show the button's own label,
// found on the card it came from, instead of the raw code.
function collectActions(node, out) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) { node.forEach((n) => collectActions(n, out)); return; }
  if (node.type === 'postback' && node.data && node.label) out[node.data] = node.label;
  for (const k in node) if (node[k] && typeof node[k] === 'object') collectActions(node[k], out);
}
const ACT_LABEL = { slip_yes: 'ยืนยันรหัสจอง', send_slip: 'ส่งสลิป', send_id: 'ส่งบัตรประชาชน', id_yes: 'บัตรถูกต้อง', id_no: 'ขอส่งบัตรใหม่',
  id_retry: 'ขอส่งบัตรใหม่', checkin_pick: 'เลือกวันเข้าอยู่', slip_no: 'รหัสจองไม่ถูก', confirm: 'ยืนยันการจอง',
  renewal_reply: 'ตอบเรื่องต่อสัญญา', RENEWAL_ACCEPT_TERMS: 'ยอมรับเงื่อนไขต่อสัญญา', RENEWAL_ASK_MORE: 'ขอถามเพิ่มเรื่องต่อสัญญา',
  RENEWAL_SIGN_SLOT_CONFIRM: 'ยืนยันวันนัดเซ็นสัญญา', RENEWAL_SIGN_SLOT_CHANGE: 'ขอเปลี่ยนวันนัดเซ็นสัญญา',
  RENEWAL_ATT_CONFIRM: 'ยืนยันว่าจะมาเซ็นสัญญา', RENEWAL_DEPOSIT_PAY: 'จ่ายค่าประกันส่วนต่าง',
  LEAVE_PICK_CHECKOUT: 'เลือกวันย้ายออก', LEAVE_REASON: 'เหตุผลย้ายออก', MOVEOUT_TENANT: 'เลือกวันย้ายออก',
  LATE_REASON: 'เหตุผลจ่ายค่าเช่าช้า', BILL_PAY_CLICK: 'กดจ่ายบิล', PARK_PAY: 'จ่ายค่าที่จอดรถ', CHECKOUT2: 'จ่ายค่าเช็กเอาต์',
  REPAIR_START: 'แจ้งซ่อม', REPAIR_DISMISS: 'ไม่แจ้งซ่อม', REPAIR_CAT: 'เลือกประเภทงานซ่อม', REPAIR_SUBMIT: 'ส่งเรื่องแจ้งซ่อม',
  ROOM_RENT_IMG: 'ดูรูปราคาห้อง', rent_cancel: 'ยกเลิก', parking_rent_request: 'ขอเช่าที่จอดรถ', fridge_rent_request: 'ขอเช่าตู้เย็น',
  RES_COMMUTE_AIRPORT: 'เดินทางไปสนามบิน', RES_COMMUTE_KMITL: 'เดินทางไป สจล.', RES_CONTACT_BIKE: 'ติดต่อวินมอเตอร์ไซค์' };
// Second part of the label from the choice inside the button data.
const ACT_CHOICE = { CONTINUE: 'ต่อสัญญา', LEAVE: 'ย้ายออก', UNDECIDED: 'ยังไม่แน่ใจ',
  JOB: 'งาน/ที่เรียน', BOUGHT_HOME: 'ซื้อบ้าน', FAMILY: 'ครอบครัว', RENT: 'ค่าเช่า', ROOM_TYPE: 'อยากได้ห้องแบบอื่น',
  ROOM_ISSUE: 'ปัญหาในห้อง', NOISE_SAFETY: 'เสียง/ความปลอดภัย', PARKING_COMMUTE: 'ที่จอดรถ/การเดินทาง', SERVICE: 'บริการ',
  OTHER: 'อื่น ๆ', SKIP: 'ไม่ตอบ', INCOME: 'รายได้ยังไม่เข้า', TODAY: 'ลืม จะโอนวันนี้', PAID_APP: 'จ่ายในแอปแล้ว', ASK: 'ขอถามก่อน',
  TRANSFER: 'โอน', transfer: 'โอน', CASH: 'เงินสด', FIX_AC: 'แอร์', FIX_BATH: 'ห้องน้ำ' };
function postbackText(text, labels) {
  const raw = String(text || ''), sp = raw.indexOf(' {');
  const data = sp > 0 ? raw.slice(0, sp) : raw;
  let params = {}; try { params = sp > 0 ? JSON.parse(raw.slice(sp + 1)) : {}; } catch (_) {}
  const q = {};
  if (data.charAt(0) === '{') { try { Object.assign(q, JSON.parse(data)); } catch (_) {} }
  else data.split('&').forEach((kv) => { const i = kv.indexOf('='); if (i > 0) { try { q[kv.slice(0, i)] = decodeURIComponent(kv.slice(i + 1)); } catch (_) { q[kv.slice(0, i)] = kv.slice(i + 1); } } });
  const act = String(q.act || q.action || '');
  const choice = ACT_CHOICE[q.answer || q.r || q.method || q.paymentMethod || q.c] || '';
  let label = labels[data] || ((ACT_LABEL[act] || (act ? act.replace(/_/g, ' ') : data.slice(0, 40))) + (choice ? ': ' + choice : ''));
  const when = params.datetime || params.date || params.time;
  if (when) {
    const dt = new Date(params.datetime || params.date);
    label += ' · ' + (isNaN(dt) ? when : dt.toLocaleDateString('th-TH', { day: 'numeric', month: 'short' }) + (params.datetime ? ' ' + params.datetime.slice(11, 16) : ''));
  }
  return '<span class="pb">👆 กดปุ่ม: ' + esc(label) + '</span>';
}
// AI replies are stored as one text but reach the customer as several LINE
// messages. Same split as the n8n Decide node. No lookbehind: older iOS Safari
// fails to parse it, which would take the whole page down.
function aiBubbles(text) {
  let body = String(text || '').trim();
  let out = [];
  const fi = body.indexOf('🏡 MAMA MANSION');
  if (fi >= 0) {
    const fe = body.indexOf('💙', fi);
    const end = fe >= 0 ? fe + '💙'.length : body.length;
    out.push(body.slice(fi, end).trim());
    body = (body.slice(0, fi) + '\\n\\n' + body.slice(end)).trim();
  }
  body.split(/\\n\\s*\\n/).map((p) => p.trim()).filter(Boolean).forEach((p) => {
    const lines = p.split('\\n').map((l) => l.trim()).filter(Boolean);
    if (lines.length >= 3 || /^ขอข้อมูลเพิ่มอีกนิด/.test(lines[0] || '')) { out.push(lines.join('\\n')); return; }
    lines.forEach((l) => l.replace(/(ครับผม|ครับ|ค่ะ|คะ)([!?.]*)\\s+(?=\\S)/g, '$1$2\\u0001').split('\\u0001')
      .map((s) => s.trim()).filter(Boolean).forEach((s) => out.push(s)));
  });
  if (out.length > 5) out = [out.slice(0, -4).join('\\n\\n'), ...out.slice(-4)];
  return out;
}
let suggOpen = '';
function renderThread(d) {
  thread = d;
  const labels = {};
  d.messages.forEach((m) => { if (m.dir === 'OUT' && m.rich) collectActions(m.rich, labels); });
  const c = d.contact || { u: current, type: 'NON_TENANT' };
  if (quickFor !== current) { quickFor = current; setQuick(false); }
  const tav = $('tav'); tav.textContent = ''; tav.style.background = colorOf(current); tav.innerHTML = esc(initial(c.name, current)) + avImg(c.pic);
  $('tname').textContent = (c.name || 'ลูกค้า') + (c.room ? ' · ' + c.room : '');
  $('tsub').textContent = c.type === 'TENANT' ? 'ผู้เช่า' + (c.tenant ? ' · ' + c.tenant : '') : 'ลูกค้าใหม่';
  const f = c.facts || {};
  const chips = c.type === 'TENANT' ? [] : FACTS.map(([k, fmt, miss]) => f[k] !== undefined && f[k] !== null && f[k] !== ''
    ? '<span class="fact">' + esc(fmt(f[k])) + '</span>' : (miss ? '<span class="fact miss">' + miss + '</span>' : '')).filter(Boolean);
  $('facts').innerHTML = chips.join(''); $('facts').hidden = !chips.length;
  let html = '', day = '';
  for (const m of d.messages) {
    const dd = new Date(m.at).toLocaleDateString('th-TH', { weekday: 'short', day: 'numeric', month: 'short' });
    if (dd !== day) { html += '<div class="day">' + dd + '</div>'; day = dd; }
    const me = m.author.startsWith('staff:'), side = m.dir === 'IN' ? 'in' : 'out ' + (me ? 'mine' : m.author === 'ai' ? 'ai' : '');
    const label = m.dir === 'IN' ? '' : (me ? m.author.slice(6) : m.author === 'ai' ? 'AI' : 'บอท');
    const stk = stickerImg(m.text);
    const sideHtml = '<div class="side"><span class="tm">' + t2(m.at) + '</span>' +
      (m.canQuote ? '<button class="rp" data-q="' + m.id + '" title="ตอบกลับข้อความนี้">↩</button>' : '') + '</div>';
    const wrap = (b, s = sideHtml) => '<div class="rrow ' + (m.dir === 'IN' ? 'ri' : 'ro') + '">' + (m.dir === 'IN' ? b + s : s + b) + '</div>';
    if (stk) { html += wrap('<div class="b stk ' + side + '">' + (label ? '<span class="w">' + esc(label) + '</span>' : '') + '<img src="' + stk + '" alt="สติกเกอร์" loading="lazy"></div>'); continue; }
    const parts = m.author === 'ai' && m.dir === 'OUT' && !m.rich && !m.quote ? aiBubbles(m.text) : [];
    if (parts.length > 1) {
      // As in LINE OA: the name on the first bubble, the time and reply button on the last.
      parts.forEach((p, i) => {
        html += wrap('<div class="b ' + side + '">' + (i === 0 ? '<span class="w">' + esc(label) + '</span>' : '') + esc(p) + '</div>',
          i === parts.length - 1 ? sideHtml : '<div class="side"></div>');
      });
      continue;
    }
    const rich = m.rich ? richHtml(m.rich) : (m.dir === 'OUT' ? summaryCard(m.text) : '');
    const pb = m.dir === 'IN' && m.kind === 'postback';
    const body = rich || (pb ? postbackText(m.text, labels) : '') || (m.media ? '<a href="' + esc(m.mediaFull || m.media) + '" target="_blank" rel="noopener"><img src="' + esc(m.media) + '" loading="lazy" alt="รูป" onerror="imgGone(this)"></a>' : esc(m.text));
    const q = m.quote;
    const qt = !q ? '' : '<div class="qt">' + (q.media ? '<img src="' + esc(q.media) + '" alt="">' : '') + '<span>↩ ' +
      (q.found ? esc(q.media ? 'รูป' : q.text) : 'ตอบกลับข้อความเก่า') + '</span></div>';
    const bubble = '<div class="b ' + side + (rich ? ' rich' : '') + '">' + (label ? '<span class="w">' + esc(label) + '</span>' : '') + qt + body + '</div>';
    html += wrap(bubble);
  }
  const box = $('msgs'), fromBottom = box.scrollHeight - box.scrollTop - box.clientHeight;
  const stick = stickToBottom || !box.dataset.ready || fromBottom < 80;
  stickToBottom = false;
  if (html && olderMore) html = '<div class="olderload">เลื่อนขึ้นเพื่อดูข้อความก่อนหน้า…</div>' + html;
  box.innerHTML = html || (pending.length ? '' : '<div class="empty">ยังไม่มีข้อความ</div>');
  pending.forEach((row) => { box.append(row); row.classList.add('placed'); });
  box.dataset.ready = '1';
  holdPosition(box, stick, fromBottom);
  const closed = c.status && c.status !== 'open';
  $('closedbar').hidden = !closed;
  if (closed) $('closedtxt').textContent = (c.status === 'muted' ? '🔕 ซ่อนถาวร' : '✓ จบแชทแล้ว · ' + (c.statusReason || '')) + (c.statusBy ? ' โดย ' + c.statusBy : '');
  $('endbtn').hidden = !!closed;
  const st = state(c), waited = c.waiting ? Math.round((Date.now() - c.lastCustomerAt) / 60000) : 0;
  $('hst').innerHTML = '<i style="background:' + DOT[st] + '"></i><span>' + (st === 'human' ? esc(c.human) + ' ดูแลแชทนี้ · AI หยุดถึง ' +
    new Date(c.humanUntil).toLocaleTimeString('th-TH', { hour: '2-digit', minute: '2-digit' }) : st === 'wait' ? 'ลูกค้ารอ ' + mins(waited) : st === 'ai' ? 'AI ดูแลแชทนี้อยู่' : 'บอทตอบอัตโนมัติ') + '</span>';
  $('hbtn').textContent = c.human ? 'ให้ AI ตอบต่อ' : 'ฉันตอบเอง';
  $('hbtn').style.background = c.human ? 'var(--raised)' : 'var(--human-soft)'; $('hbtn').style.color = c.human ? 'var(--ink)' : 'var(--human)';
  $('hbtn').dataset.on = c.human ? '0' : '1';
  $('sugg').innerHTML = d.draft ? '<div class="suggest" id="suggbox"><div class="lbl"><span>✨ AI แนะนำคำตอบ</span><span>ยังไม่ได้ส่ง</span></div><p id="suggtxt">' + esc(d.draft.text) + '</p><div class="smore" id="suggmore">ดูทั้งหมด ▾</div>' +
    '<div class="acts"><button class="btn go" id="useDraft">ส่งเลย</button><button class="btn" id="editDraft">แก้ก่อนส่ง</button></div></div>' : '';
  if (d.draft) {
    const box = $('suggbox'), txt = $('suggtxt');
    if (txt.scrollHeight > txt.clientHeight + 2) box.classList.add('long');
    const flip = () => { if (!box.classList.contains('long')) return; const o = box.classList.toggle('open'); suggOpen = o ? d.draft.id : ''; $('suggmore').textContent = o ? 'ย่อ ▴' : 'ดูทั้งหมด ▾'; };
    if (suggOpen === d.draft.id) { suggOpen = ''; flip(); }
    $('suggmore').onclick = flip; txt.onclick = () => { if (!box.classList.contains('open')) flip(); };
    $('useDraft').onclick = () => send(d.draft.text, d.draft.id);
    $('editDraft').onclick = () => { $('text').value = d.draft.text; $('text').dataset.draft = d.draft.id; grow(); $('text').focus(); };
  }
}
// Re-rendering rebuilds every image and sticker; each one grows when it loads
// and pushes the conversation down, which looked like the chat jumping up.
// Keep the same distance from the bottom (the latest message, when the user
// was there) until the images have settled.
let stickToBottom = false, settleObserver = null, holdGen = 0;
function holdPosition(box, stick, fromBottom) {
  // Each render starts a new hold; an older one (or a hold the user has
  // scrolled away from) must never move the chat again. Lazy images further
  // up load while the user scrolls up, and their load events used to throw
  // the chat back to the bottom.
  const gen = ++holdGen;
  let live = true;
  const apply = () => { if (live && gen === holdGen) box.scrollTop = stick ? box.scrollHeight : Math.max(0, box.scrollHeight - box.clientHeight - fromBottom); };
  const stop = () => { live = false; if (settleObserver) { settleObserver.disconnect(); settleObserver = null; } };
  apply();
  box.querySelectorAll('img').forEach((img) => { if (!img.complete) img.addEventListener('load', apply, { once: true }); });
  if (settleObserver) settleObserver.disconnect();
  if (window.ResizeObserver) {
    settleObserver = new ResizeObserver(apply);
    [...box.children].forEach((el) => settleObserver.observe(el));
  }
  setTimeout(stop, 2000);
  // Never fight the user's own scrolling.
  box.addEventListener('wheel', stop, { once: true, passive: true });
  box.addEventListener('touchstart', stop, { once: true, passive: true });
  // The composer and AI card below can change height after this render too.
  requestAnimationFrame(apply);
}
function mergeSeen(list) { list.forEach((m) => seen.set(m.id, m)); return [...seen.values()].sort((a, b) => a.at - b.at || a.id - b.id); }
function nearBottom(box, px) { return box.scrollHeight - box.scrollTop - box.clientHeight < px; }
async function loadThread(fromTick) {
  if (!current) return;
  const u = current;
  const d = await api('/inbox/api/messages?u=' + u);
  if (u !== current) return;
  if (!seen.size) olderMore = !!d.more;
  d.messages = mergeSeen(d.messages);
  const c = d.contact || {};
  const sig = d.messages.length + ':' + (d.messages.at(-1) || {}).id + ':' + c.humanUntil + ':' + (d.draft || {}).id + ':' + c.type + ':' + c.room + ':' + c.tenant + ':' + c.status;
  if (sig === lastSig) return;
  // A poll while the user reads further up waits until they come back down,
  // so the chat never moves under their finger.
  const box = $('msgs');
  if (fromTick && box.dataset.ready && !nearBottom(box, 150)) { deferred = { d, sig }; $('newpill').hidden = false; return; }
  deferred = null; $('newpill').hidden = true;
  lastSig = sig; renderThread(d);
}
function showDeferred(stick) {
  if (!deferred) return;
  const { d, sig } = deferred; deferred = null; $('newpill').hidden = true;
  lastSig = sig; if (stick) stickToBottom = true; renderThread(d);
}
async function loadOlder() {
  if (!current || !olderMore || loadingOlder || !thread || !seen.size) return;
  loadingOlder = true;
  const u = current, oldest = Math.min(...[...seen.values()].map((m) => m.at));
  try {
    const d = await api('/inbox/api/messages?u=' + u + '&before=' + (oldest + 1));
    if (u !== current) return;
    const before = seen.size;
    const all = mergeSeen(d.messages);
    olderMore = !!d.more && seen.size > before;
    if (seen.size === before) return;
    const base = deferred ? deferred.d : thread;
    const next = { ...base, messages: all };
    if (deferred) deferred.d = next;
    else { lastSig = ''; renderThread(next); }
  } catch (_) {} finally { loadingOlder = false; }
}
$('msgs').addEventListener('scroll', () => {
  const box = $('msgs');
  if (box.scrollTop < 400) loadOlder();
  if (deferred && nearBottom(box, 80)) showDeferred(false);
}, { passive: true });
$('newpill').onclick = () => showDeferred(true);
function openThread(u) {
  setReply(null); $('stkpanel').hidden = true; quickFor = null; pending = []; current = u; lastSig = ''; seen = new Map(); olderMore = false; loadingOlder = false; deferred = null; $('newpill').hidden = true; $('msgs').dataset.ready = ''; $('msgs').innerHTML = ''; $('sugg').innerHTML = '';
  $('phone').classList.add('open'); history.pushState({ u }, '', '#' + u); loadThread();
}
// Swipe right on a chat to go back to the list, like iOS: the chat follows the
// finger, the list slides in behind it, and letting go past a third (or a
// quick flick) finishes the gesture.
(() => {
  const th = document.querySelector('.screen.thread'), home = document.querySelector('.screen.home'), ph = $('phone');
  let x0 = 0, y0 = 0, t0 = 0, dx = 0, mode = '';
  th.addEventListener('touchstart', (e) => {
    if (!ph.classList.contains('open') || e.touches.length > 1) { mode = 'no'; return; }
    // Leave horizontal scrollers (cards, shortcut row, sticker tabs) alone.
    const el = e.target.closest('.fx-scroll,.quick,.stktabs,textarea,[data-noswipe]');
    if (el && el.scrollWidth > el.clientWidth) { mode = 'no'; return; }
    x0 = e.touches[0].clientX; y0 = e.touches[0].clientY; t0 = Date.now(); dx = 0; mode = '';
  }, { passive: true });
  th.addEventListener('touchmove', (e) => {
    if (mode === 'no') return;
    const mx = e.touches[0].clientX - x0, my = e.touches[0].clientY - y0;
    if (!mode) { if (Math.abs(mx) < 10 && Math.abs(my) < 10) return; mode = mx > 0 && mx > Math.abs(my) * 1.2 ? 'x' : 'no'; if (mode === 'x') ph.classList.add('drag'); }
    if (mode !== 'x') return;
    e.preventDefault();
    dx = Math.max(0, mx); const w = th.offsetWidth, k = dx / w;
    th.style.transform = 'translateX(' + dx + 'px)'; home.style.transform = 'translateX(' + (-25 + 25 * k) + '%)';
  }, { passive: false });
  const end = () => {
    if (mode !== 'x') { mode = ''; return; }
    mode = ''; ph.classList.remove('drag');
    const w = th.offsetWidth, v = dx / Math.max(1, Date.now() - t0);
    th.style.transform = ''; home.style.transform = '';
    if (dx > w / 3 || (v > 0.5 && dx > 40)) { th.style.transform = 'translateX(' + dx + 'px)'; requestAnimationFrame(() => { th.style.transform = ''; history.back(); }); }
  };
  th.addEventListener('touchend', end); th.addEventListener('touchcancel', end);
})();
function closeThread() { current = null; $('phone').classList.remove('open'); loadList(); loadMe(); }
// Staff can reply to one message; LINE quotes it above their text.
let replyTo = null;
function setReply(m) {
  replyTo = m || null;
  $('replybar').hidden = !m;
  if (m) { $('replytxt').textContent = '↩ ตอบกลับ: ' + (m.media && !m.rich ? 'รูป' : String(m.text || '').replace(/\\s+/g, ' ')); $('text').focus(); }
}
$('replyx').onclick = () => setReply(null);
$('msgs').addEventListener('click', (e) => {
  const b = e.target.closest('.rp');
  if (b && thread) { setReply(thread.messages.find((m) => String(m.id) === b.dataset.q)); return; }
  // Touch screens have no hover: tapping a message shows its reply button
  // in place of the time, like LINE OA. Links and buttons inside keep working.
  const row = e.target.closest('.rrow');
  if (!row || e.target.closest('a,button') || !row.querySelector('.rp')) return;
  const was = row.classList.contains('sel');
  $('msgs').querySelectorAll('.rrow.sel').forEach((r) => r.classList.remove('sel'));
  if (!was) row.classList.add('sel');
});
// Bubbles shown before the server answers. Re-renders keep them at the end;
// once the send succeeds they are dropped and the real message takes their place.
let pending = [];
function addPending(innerHtml, cls) {
  const row = document.createElement('div');
  // Same markup as the message the server will return (name + time), so the
  // swap to the real one is invisible. "Sending" only shows if it is slow.
  row.className = 'rrow ro pend';
  row.innerHTML = '<div class="side"><span class="tm">' + t2(Date.now()) + '</span></div><div class="b out mine ' + (cls || '') + '">' +
    (myName ? '<span class="w">' + esc(myName) + '</span>' : '') + innerHtml + '</div>';
  row._slow = setTimeout(() => { row.classList.add('wait'); row.querySelector('.tm').textContent = 'กำลังส่ง…'; }, 900);
  pending.push(row);
  const box = $('msgs'); const empty = box.querySelector('.empty'); if (empty) empty.remove();
  box.append(row);
  box.scrollTo({ top: box.scrollHeight, behavior: matchMedia('(prefers-reduced-motion:reduce)').matches ? 'auto' : 'smooth' });
  try { navigator.vibrate && navigator.vibrate(8); } catch (_) {}
  return row;
}
function pendingDone(row) {
  clearTimeout(row._slow); row.classList.add('sent');
  if (row.classList.contains('wait')) { row.classList.remove('wait'); row.querySelector('.tm').textContent = t2(Date.now()); }
  // Wait for the rise to finish before the real message replaces this one.
  setTimeout(async () => { stickToBottom = true; pending = pending.filter((x) => x !== row); lastSig = ''; await loadThread(); }, 450);
}
function pendingFail(row, retry) {
  clearTimeout(row._slow); row.classList.remove('wait'); row.classList.add('fail');
  const tm = row.querySelector('.tm'); tm.textContent = 'ส่งไม่ได้ แตะเพื่อลองใหม่';
  tm.onclick = () => { pending = pending.filter((x) => x !== row); row.remove(); retry(); };
}
function popSend() { const b = $('send'); b.classList.remove('pop'); void b.offsetWidth; b.classList.add('pop'); }
async function send(text, draftId, kind) {
  if (!current || (!kind && !String(text || '').trim())) return;
  const waited = thread && thread.contact && thread.contact.waiting ? Math.max(1, Math.round((Date.now() - thread.contact.lastCustomerAt) / 60000)) : 0;
  const body = { u: current, text, draftId: draftId || $('text').dataset.draft || undefined, kind, quoteId: replyTo ? replyTo.id : undefined };
  const quote = replyTo ? '<div class="qt"><span>↩ ' + esc(replyTo.media && !replyTo.rich ? 'รูป' : String(replyTo.text || '')) + '</span></div>' : '';
  // Clear the composer first: the message is already "on its way" on screen.
  $('text').value = ''; delete $('text').dataset.draft; grow(); setReply(null); popSend();
  if (draftId) { const sg = $('sugg').firstElementChild; if (sg) sg.classList.add('gone'); }
  const row = addPending(quote + esc(text));
  try {
    const d = await api('/inbox/api/send', { method: 'POST', body: JSON.stringify(body) });
    if (!d.ok) throw new Error('send');
    pendingDone(row);
    if (waited || draftId) toast('ส่งแล้ว ✓' + (waited ? ' ตอบใน ' + mins(waited) : '') + (draftId ? ' · ใช้คำแนะนำ AI' : ''));
  } catch (_) {
    pendingFail(row, () => { $('text').value = text; if (body.draftId) $('text').dataset.draft = body.draftId; grow(); $('text').focus(); });
  }
}
function grow() { const t = $('text'); t.style.height = 'auto'; t.style.height = Math.min(t.scrollHeight, 120) + 'px'; }
$('list').addEventListener('click', (e) => {
  const m = e.target.closest('#moreBtn');
  if (m) { filter = m.dataset.f; [...$('tabs').children].forEach((x) => x.classList.toggle('on', x.dataset.f === filter)); loadList(); return; }
  const r = e.target.closest('.row'); if (r) openThread(r.dataset.u);
});
$('tabs').addEventListener('click', (e) => { const b = e.target.closest('.tab'); if (!b) return;
  filter = b.dataset.f; [...$('tabs').children].forEach((x) => x.classList.toggle('on', x === b)); loadList(); });
let qt; $('q').addEventListener('input', () => { $('qx').hidden = !$('q').value; clearTimeout(qt); qt = setTimeout(loadList, 300); });
// One tap clears the search; the keyboard stays closed (no focus on the box).
$('qx').addEventListener('click', () => { $('q').value = ''; $('qx').hidden = true; clearTimeout(qt); loadList(); });
$('back').onclick = () => history.back();
window.onpopstate = () => { if (current) closeThread(); };
$('text').addEventListener('input', grow);
$('send').onclick = () => send($('text').value);
let shortcuts = [];
// Split a leading emoji off the label so the phone grid can show it as the icon.
function qkParts(label) {
  const m = String(label).match(/^(\\p{Extended_Pictographic}[\\u{FE0F}\\u{200D}\\p{Extended_Pictographic}]*)\\s*(.*)$/u);
  return m ? [m[1], m[2]] : ['💬', String(label)];
}
function qkHtml(id, label, attr) {
  const [ic, t] = qkParts(label);
  return '<button ' + attr + '="' + id + '"><span class="qi">' + ic + '</span><span class="ql" data-full="' + esc(label) + '" data-short="' + esc(t) + '">' + esc(t) + '</span></button>';
}
function renderQuick() {
  $('quick').innerHTML = shortcuts.map((x) => qkHtml(x.id, x.label, 'data-id')).join('') + qkHtml(1, '✏️ แก้ปุ่ม', 'data-edit');
}
// The shortcut tray (room cards, rates, booking link) is for new customers:
// open by default for them, folded away for tenants. Staff can toggle it.
function setQuick(open) {
  $('quick').hidden = !open; $('qkbtn').classList.toggle('on', open); $('qkbtn').textContent = open ? '✕' : '+';
  if (open) $('stkpanel').hidden = true;
}
let quickFor = null;
$('qkbtn').onclick = () => setQuick($('quick').hidden);
async function loadShortcuts() { const d = await api('/inbox/api/shortcuts'); shortcuts = d.shortcuts || []; renderQuick(); }
$('quick').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  if (b.dataset.edit) { openScSheet(); return; }
  const x = shortcuts.find((s) => String(s.id) === b.dataset.id); if (!x) return;
  if (x.kind === 'text') { $('text').value = x.body; grow(); $('text').focus(); return; }
  // Two taps for cards and images: they go out at once and cannot be edited.
  const ql = b.querySelector('.ql');
  if (!b.classList.contains('arm')) { b.classList.add('arm'); ql.textContent = 'แตะอีกครั้งเพื่อส่ง';
    setTimeout(() => { b.classList.remove('arm'); ql.textContent = ql.dataset.short; }, 3000); return; }
  b.classList.remove('arm'); ql.textContent = ql.dataset.short; sendShortcut(x);
});
// Bots can only send LINE's free sticker packages (ids listed by LINE); the
// stickers the OA bought in OA Manager are not available to the API.
const STICKER_PACKS = [
  [11537, 52002734, 40], [11538, 51626494, 40], [11539, 52114110, 40],
  [446, 1988, 40], [789, 10855, 40], [1070, 17839, 40],
  [6136, 10551376, 24], [6325, 10979904, 24], [6359, 11069848, 24], [6362, 11087920, 24], [6370, 11088016, 24],
  [8515, 16581242, 24], [8522, 16581266, 24], [8525, 16581290, 24]
];
const stkUrl = (id) => 'https://stickershop.line-scdn.net/stickershop/v1/sticker/' + id + '/android/sticker.png';
let stkPack = 0;
function renderStickers() {
  $('stktabs').innerHTML = STICKER_PACKS.map((p, i) => '<button data-p="' + i + '" class="' + (i === stkPack ? 'on' : '') + '"><img loading="lazy" src="' + stkUrl(p[1]) + '" alt=""></button>').join('');
  const [pkg, first, n] = STICKER_PACKS[stkPack];
  let h = '';
  for (let i = 0; i < n; i++) h += '<button data-pkg="' + pkg + '" data-s="' + (first + i) + '"><img loading="lazy" src="' + stkUrl(first + i) + '" alt="สติกเกอร์"></button>';
  $('stkgrid').innerHTML = h;
}
$('stkbtn').onclick = () => { const p = $('stkpanel'); p.hidden = !p.hidden; if (!p.hidden) { setQuick(false); renderStickers(); } };
$('stktabs').addEventListener('click', (e) => { const b = e.target.closest('button'); if (!b) return; stkPack = Number(b.dataset.p); renderStickers(); });
// Two taps like the card shortcuts: a sticker goes out at once and cannot be taken back.
$('stkgrid').addEventListener('click', async (e) => {
  const b = e.target.closest('button'); if (!b || !current) return;
  if (!b.classList.contains('arm')) { [...$('stkgrid').children].forEach((x) => x.classList.remove('arm')); b.classList.add('arm'); return; }
  b.classList.remove('arm'); $('stkpanel').hidden = true;
  const img = b.querySelector('img'), row = addPending(img ? '<img src="' + esc(img.src) + '" alt="สติกเกอร์">' : 'สติกเกอร์', 'stk');
  const d = await api('/inbox/api/send', { method: 'POST', body: JSON.stringify({ u: current, kind: 'sticker', packageId: b.dataset.pkg, stickerId: b.dataset.s }) }).catch(() => ({}));
  if (d.ok) pendingDone(row); else pendingFail(row, () => { $('stkpanel').hidden = false; renderStickers(); });
});
// Prepare the JPEG or first video frame before showing the send confirmation.
let attachment = null, attachmentVersion = 0;
function loadImage(file) {
  return new Promise((ok, bad) => { const img = new Image(); const u = URL.createObjectURL(file);
    img.onload = () => { URL.revokeObjectURL(u); ok(img); }; img.onerror = () => { URL.revokeObjectURL(u); bad(new Error('decode')); }; img.src = u; });
}
function jpegOf(img, maxSide, quality) {
  const width = img.naturalWidth || img.videoWidth, height = img.naturalHeight || img.videoHeight;
  const s = Math.min(1, maxSide / Math.max(width, height));
  const c = document.createElement('canvas'); c.width = Math.max(1, Math.round(width * s)); c.height = Math.max(1, Math.round(height * s));
  const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); g.drawImage(img, 0, 0, c.width, c.height);
  return c.toDataURL('image/jpeg', quality);
}
async function videoPreview(file) {
  const video = document.createElement('video');
  video.preload = 'auto'; video.muted = true; video.playsInline = true;
  const url = URL.createObjectURL(file);
  try {
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('decode timeout')), 10000);
      video.onerror = () => { clearTimeout(timer); reject(new Error('decode')); };
      video.onloadeddata = () => {
        clearTimeout(timer);
        try { resolve(jpegOf(video, 640, 0.8)); } catch (err) { reject(err); }
      };
      video.src = url;
    });
  } finally {
    video.onloadeddata = video.onerror = null;
    video.removeAttribute('src'); video.load(); URL.revokeObjectURL(url);
  }
}
$('photobtn').onclick = () => { if (current) $('photofile').click(); };
$('photofile').addEventListener('change', () => {
  const f = $('photofile').files[0]; $('photofile').value = ''; if (f) openAttachment(f);
});
// A screenshot pasted (Cmd/Ctrl+V) anywhere in an open chat opens the same send sheet.
document.addEventListener('paste', (e) => {
  if (!current || !$('photosheet').hidden) return;
  const item = [...((e.clipboardData && e.clipboardData.items) || [])].find((i) => i.kind === 'file' && i.type.startsWith('image/'));
  const f = item && item.getAsFile();
  if (!f) return;
  e.preventDefault(); openAttachment(f);
});
document.addEventListener('keydown', (e) => {
  if ($('photosheet').hidden) return;
  if (e.key === 'Enter') { e.preventDefault(); $('photosend').click(); }
  else if (e.key === 'Escape') closePhoto();
});
async function openAttachment(f) {
  const u = current, version = ++attachmentVersion;
  const video = f.type === 'video/mp4' || /\\.mp4$/i.test(f.name);
  const label = video ? 'วิดีโอ' : 'รูป';
  if (video && f.size > ${INBOX_VIDEO_MAX}) { toast('วิดีโอต้องไม่เกิน 24 MB'); return; }
  if (!video && f.type.startsWith('video/')) { toast('กรุณาเลือกวิดีโอ MP4'); return; }
  try {
    const img = video ? null : await loadImage(f);
    let orig = video ? f : jpegOf(img, 2048, 0.85).split(',')[1];
    if (!video && orig.length > 13000000) orig = jpegOf(img, 1600, 0.75).split(',')[1];
    let preview = video ? await videoPreview(f) : jpegOf(img, 640, 0.8);
    if (!video && preview.length > 1300000) preview = jpegOf(img, 480, 0.6);
    if (current !== u || version !== attachmentVersion) return;
    attachment = { u, video, label, orig, preview: preview.split(',')[1] };
    $('phototitle').textContent = 'ส่ง' + label + 'นี้ให้ลูกค้า';
    $('photosend').textContent = 'ส่ง' + label;
    $('photoprev').src = preview; $('photosheet').hidden = false;
  } catch (_) { toast(video ? 'เปิดวิดีโอนี้ไม่ได้ ลองใช้ไฟล์ MP4 อื่น' : 'เปิดรูปนี้ไม่ได้ ลองรูปอื่น'); }
}
function closePhoto() {
  if ($('photosend').disabled) return;
  $('photosheet').hidden = true; attachment = null; $('photoprev').removeAttribute('src');
}
$('photocancel').onclick = closePhoto;
$('photosheet').addEventListener('click', (e) => { if (e.target === $('photosheet')) closePhoto(); });
$('photosend').onclick = async () => {
  if (!attachment || $('photosend').disabled) return;
  const { u, video, label, orig, preview } = attachment;
  if (u !== current) { closePhoto(); return; }
  $('photosend').disabled = true; $('photosend').textContent = 'กำลังส่ง…';
  let sent = false;
  try {
    let body;
    if (video) {
      body = new FormData();
      body.set('u', u); body.set('kind', 'video'); body.set('orig', orig);
      body.set('preview', new Blob([Uint8Array.from(atob(preview), (c) => c.charCodeAt(0))], { type: 'image/jpeg' }), 'preview.jpg');
    } else {
      body = JSON.stringify({ u, kind: 'photo', orig, preview });
    }
    const d = await api('/inbox/api/send', { method: 'POST', body });
    if (!d.ok) throw new Error(d.error);
    sent = true;
  } catch (_) { toast('ส่ง' + label + 'ไม่สำเร็จ ลองอีกครั้ง'); }
  finally { $('photosend').disabled = false; $('photosend').textContent = 'ส่ง' + label; }
  if (sent) {
    closePhoto(); toast('ส่ง' + label + 'แล้ว ✓'); lastSig = ''; stickToBottom = true; loadThread();
  }
};
async function sendShortcut(x) {
  const row = addPending(esc(x.label));
  const d = await api('/inbox/api/send', { method: 'POST', body: JSON.stringify({ u: current, shortcutId: x.id }) }).catch(() => ({}));
  if (d.ok) pendingDone(row); else pendingFail(row, () => sendShortcut(x));
}
let editing = null;
function renderScList() {
  $('sclist').innerHTML = shortcuts.map((x) => '<div class="sc"><div class="t">' + esc(x.label) + '<small>' +
    esc(x.kind === 'roomcard' ? 'การ์ดรูปห้อง + ข้อมูลทุกหัวข้อ' : x.kind === 'image' ? 'รูป: ' + x.body : x.body) + '</small></div>' +
    '<button type="button" data-ed="' + x.id + '">แก้</button><button type="button" data-del="' + x.id + '">ลบ</button></div>').join('');
}
function fillForm(x) { editing = x ? x.id : null; $('scLabel').value = x ? x.label : ''; $('scKind').value = x ? x.kind : 'text'; $('scBody').value = x ? x.body || '' : ''; }
function openScSheet() {
  const sheet = $('scsheet');
  renderScList(); fillForm(null); sheet.hidden = false;
  sheet.querySelector('.pane').scrollTop = 0;
}
$('sclist').addEventListener('click', async (e) => {
  const ed = e.target.closest('[data-ed]'), del = e.target.closest('[data-del]');
  if (ed) {
    fillForm(shortcuts.find((s) => String(s.id) === ed.dataset.ed));
    $('scform').scrollIntoView({ block: 'start' });
    return;
  }
  if (del) {
    if (del.dataset.armed !== '1') { del.dataset.armed = '1'; del.textContent = 'ยืนยันลบ'; return; }
    const d = await api('/inbox/api/shortcuts/delete', { method: 'POST', body: JSON.stringify({ id: Number(del.dataset.del) }) });
    shortcuts = d.shortcuts || []; renderScList(); renderQuick(); toast('ลบปุ่มแล้ว');
  }
});
$('scSave').onclick = async () => {
  const d = await api('/inbox/api/shortcuts', { method: 'POST', body: JSON.stringify({ id: editing, label: $('scLabel').value, kind: $('scKind').value, body: $('scBody').value }) });
  if (!d.ok) { toast(d.error === 'image_url' ? 'ลิงก์รูปต้องเป็น https และลงท้าย .jpg หรือ .png' : 'กรอกชื่อปุ่มและข้อความก่อน'); return; }
  shortcuts = d.shortcuts || []; renderScList(); renderQuick(); fillForm(null); toast('บันทึกปุ่มแล้ว');
};
$('scNew').onclick = () => fillForm(null);
$('scClose').onclick = () => { $('scsheet').hidden = true; };
$('endbtn').onclick = () => { $('endsheet').hidden = false; };
$('endcancel').onclick = () => { $('endsheet').hidden = true; };
$('endsheet').addEventListener('click', async (e) => {
  if (e.target === $('endsheet')) { $('endsheet').hidden = true; return; }
  const o = e.target.closest('[data-st]'); if (!o) return;
  await api('/inbox/api/status', { method: 'POST', body: JSON.stringify({ u: current, status: o.dataset.st, reason: o.dataset.r }) });
  $('endsheet').hidden = true; toast(o.dataset.st === 'muted' ? 'ซ่อนแชทนี้แล้ว AI จะไม่ตอบ' : 'จบแชทแล้ว');
  history.back();
});
$('reopen').onclick = async () => {
  await api('/inbox/api/status', { method: 'POST', body: JSON.stringify({ u: current, status: 'open' }) });
  toast('เปิดแชทอีกครั้งแล้ว'); lastSig = ''; loadThread();
};
$('hbtn').onclick = async () => {
  const on = $('hbtn').dataset.on === '1';
  await api('/inbox/api/hold', { method: 'POST', body: JSON.stringify({ u: current, on }) });
  toast(on ? 'AI หยุดตอบแชทนี้ 24 ชม.' : 'ให้ AI ตอบต่อแล้ว'); lastSig = ''; loadThread();
};
function tick() { (current ? loadThread(true) : loadList()).catch(() => {}); }
// Login. On iPhone a home-screen app does not share storage with Safari, so
// it signs in on its own: "เข้าสู่ระบบด้วย LINE" sends a random state through
// LINE Login and the app polls for the token, wherever LINE finished the login.
function showLogin(note) {
  let pending = ''; try { pending = localStorage.getItem('pendingLogin') || ''; } catch (_) {}
  document.body.innerHTML = '<div class="empty" style="padding-top:80px">' +
    '<img src="/inbox/icon-180.png" width="88" height="88" style="border-radius:20px" alt=""><h2 style="font:700 22px var(--display);color:var(--ink)">Mama Inbox</h2>' +
    (note ? '<p>' + esc(note) + '</p>' : '') +
    '<p id="lgmsg">' + (pending ? 'กำลังรอยืนยันใน LINE…' : 'สำหรับเจ้าหน้าที่มามา แมนชั่น') + '</p>' +
    '<button id="lgbtn" style="margin-top:12px;padding:13px 22px;border-radius:999px;background:#06c755;color:#fff;font-weight:600;font-size:16px">เข้าสู่ระบบด้วย LINE</button>' +
    '<p style="margin-top:24px;font-size:13px">หรือพิมพ์ <b>inbox</b> ในแชท LINE กับมามา แมนชั่น เพื่อรับลิงก์</p></div>';
  const start = () => {
    const s = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('');
    try { localStorage.setItem('pendingLogin', s); } catch (_) {}
    location.href = '/inbox/auth/start?s=' + s;
  };
  document.getElementById('lgbtn').onclick = start;
  if (pending) { pollLogin(pending); return; }
  // Opening the app signed out goes straight to LINE, once per launch, so a
  // refused or cancelled login shows the button instead of looping.
  let tried = false; try { tried = sessionStorage.getItem('autoLogin') === '1'; sessionStorage.setItem('autoLogin', '1'); } catch (_) { tried = true; }
  if (!tried) { const m = document.getElementById('lgmsg'); if (m) m.textContent = 'กำลังเชื่อมต่อ LINE…'; setTimeout(start, 400); }
}
function pollLogin(s) {
  let tries = 0;
  const t = setInterval(async () => {
    tries++;
    try {
      const d = await (await fetch('/inbox/auth/poll?s=' + s, { cache: 'no-store' })).json();
      if (d.ok && d.token) {
        clearInterval(t);
        try { localStorage.setItem('inboxToken', d.token); localStorage.removeItem('pendingLogin'); } catch (_) {}
        location.replace('/inbox');
      } else if (d.expired || tries > 300) {
        clearInterval(t);
        try { localStorage.removeItem('pendingLogin'); } catch (_) {}
        const m = document.getElementById('lgmsg'); if (m) m.textContent = 'หมดเวลา กดเข้าสู่ระบบอีกครั้ง';
      }
    } catch (_) {}
  }, 2000);
}
// iOS (and LINE's in-app browser) keeps the layout viewport full height when
// the keyboard opens and covers the bottom of the page with it, which hid the
// messages, the AI card and Send. Size the app to the visual viewport instead
// and switch to a compact layout while typing.
(function fitKeyboard() {
  const vv = window.visualViewport, ph = $('phone');
  if (!vv) return;
  let full = vv.height, lastFit = '';
  const typing = () => { const a = document.activeElement; return !!a && (a.tagName === 'TEXTAREA' || (a.tagName === 'INPUT' && a.type !== 'file')); };
  const fit = () => {
    const box = $('msgs'), fromBottom = box.scrollHeight - box.scrollTop - box.clientHeight;
    if (!typing()) full = Math.max(vv.height, window.innerHeight * 0.6);
    const kb = typing() && vv.height < full - 120;
    // iOS fires viewport scroll/resize events while the chat is being
    // scrolled; setting scrollTop then stops the swipe and snaps it back.
    const key = kb ? 'kb:' + Math.round(vv.height) + ':' + Math.round(vv.offsetTop) : 'full';
    if (key === lastFit) return;
    lastFit = key;
    ph.classList.toggle('kb', kb);
    ph.style.height = kb ? Math.round(vv.height) + 'px' : '';
    ph.style.transform = kb && vv.offsetTop ? 'translateY(' + Math.round(vv.offsetTop) + 'px)' : '';
    if (window.scrollY) window.scrollTo(0, 0);
    box.scrollTop = fromBottom < 80 ? box.scrollHeight : Math.max(0, box.scrollHeight - box.clientHeight - fromBottom);
  };
  vv.addEventListener('resize', fit);
  vv.addEventListener('scroll', fit);
  window.addEventListener('orientationchange', () => { setTimeout(() => { full = Math.max(vv.height, window.innerHeight); fit(); }, 300); });
  document.addEventListener('focusin', () => setTimeout(fit, 50));
  document.addEventListener('focusout', () => setTimeout(fit, 50));
})();
if (!token) { showLogin(''); }
else {
  loadMe().catch(() => {});
  loadShortcuts().catch(() => {});
  if (location.hash.length > 2) openThread(location.hash.slice(1)); else loadList();
  setInterval(tick, 5000); setInterval(() => { if (!current) loadMe().catch(() => {}); }, 60000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) tick(); });
}
</script>
</body>
</html>`;
