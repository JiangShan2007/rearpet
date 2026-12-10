package com.rearpet.pet;

import android.app.Activity;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.graphics.Color;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.WindowManager;
import android.webkit.ConsoleMessage;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.webkit.ValueCallback;
import android.widget.TextView;

import java.io.File;
import java.io.FileOutputStream;

public class MainActivity extends Activity {

    private static final String TAG = "rearpet";

    /** 背屏的 displayId。移动操作只认这个数字，绝不碰主屏 0。 */
    private static final int REAR_DISPLAY = 1;

    /**
     * 宠物画面有两个来源：
     *  - 电脑上的桥接服务（adb reverse 之后手机 localhost:8080 就是电脑 8080），
     *    开发期贴出的页面改动刷新就能看到；
     *  - APK 里内置的离线副本（assets/pet/），拔掉 USB、电脑关机都能用。
     * 先试电脑，连不上就自动退回离线副本。
     */
    private static final String REMOTE_URL = "http://127.0.0.1:8080/pet/index.html";
    /** 电脑上连不上时，最多等这么久就切内置副本 */
    private static final long REMOTE_TIMEOUT_MS = 2500L;

    /** 内置副本由 app 自己的本地服务提供（端口运行时才知道，见 LocalAssets） */
    private volatile String localUrl = null;
    /**
     * 广播口令。注册接收器之前生成并落到 App 私有目录，petd 发广播时带上它；
     * 没有正确口令的广播一律丢弃（防止任意第三方 App 往宠物页面注入 JS）。
     */
    private volatile String bcastToken = null;
    /** 桥接健康探测线程（见 startBridgeProbe） */
    private Thread bridgeProbeThread;
    /** 每次进程启动都换一个值，用于绝对避免命中旧缓存 */
    private final long bootNonce = System.currentTimeMillis();

    private WebView web;
    private BroadcastReceiver rx;
    private final Handler ui = new Handler(Looper.getMainLooper());
    /** 每秒踢一次页面轮询；null 表示没装。见 startPollNudge()。 */
    private Runnable pollNudge;
    private int nudgeCount;              // 一共踢了多少脚
    private int nudgeAcked;              // 其中回了话的
    private int nudgeMissStreak;         // 连续多少脚没回话（回话 = WebView 还活着）
    private long lastNudgePostedAt;      // 上一脚是什么时候踢的
    private long lastNudgeAckAt;         // 最近一次收到回话的时间
    private String lastNudgeReport = ""; // 页面最近一次自报的状态（__petPoll 的 JSON）
    private int lastBreaks = 0;          // 页面自报的断路器次数；初值必须与页面一致(0)，否则启动时必报一条假警
    private boolean noHookLogged;
    /** 页面自报桥接不通（电脑关机 / 拔线）。这时没必要每秒踢，放慢到 3 秒，省点电 */
    private boolean bridgeDownSeen;
    /** 上次因为「页面僵死」而重载的时间，用来限流（毫秒） */
    private long lastStaleReload = 0;
    /** 宠物画面是否已经显示出来（在主屏上就一直是 false） */
    private volatile boolean petShown = false;
    /** 本次加载是否已经成功（用来判断该不该超时回退） */
    private volatile boolean pageLoaded = false;
    /** 已经退到离线副本了，别再反复回退 */
    private volatile boolean triedLocal = false;
    /** 主框架报错过，onPageFinished 就不算成功 */
    private volatile boolean mainError = false;

    @Override
    protected void onCreate(Bundle b) {
        super.onCreate(b);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);

        if (Build.VERSION.SDK_INT >= 28) {
            WindowManager.LayoutParams lp = getWindow().getAttributes();
            lp.layoutInDisplayCutoutMode =
                    WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_ALWAYS;
            getWindow().setAttributes(lp);
        }

        // 前台服务：防止背屏休眠时进程被冻结
        try {
            Intent svc = new Intent(this, PetService.class);
            if (Build.VERSION.SDK_INT >= 26) startForegroundService(svc);
            else startService(svc);
        } catch (Throwable ignored) { }

        // 先把内置页面的本地服务拉起来，这样电脑连不上时能立刻退回它
        try {
            LocalAssets la = new LocalAssets(getAssets(), "pet");
            if (la.start()) {
                localUrl = "http://127.0.0.1:" + LocalAssets.port + "/index.html";
                Log.i(TAG, "local asset server on " + localUrl);
            } else {
                Log.e(TAG, "local asset server failed to bind");
            }
        } catch (Throwable t) {
            Log.e(TAG, "local asset server error", t);
        }

        writeBcastToken();
        registerRx();

        // 关键分岔：只有在背屏上才画宠物。
        // 在主屏上画宠物 = 用户正常用手机时被整屏占住（用户反馈过），所以主屏
        // 只显示一行提示，并立刻请求“搬到背屏去”。
        if (onRear()) {
            showPet();
        } else {
            offerRelocate();
        }
    }

    /**
     * 是否在背屏上。
     *
     * 两个判据缺一不可：
     *  - getDisplay()：正常情况下的权威答案；
     *  - 配置里的小屏高度：`am display move-stack` 把任务搬到**睡着的**背屏时，
     *    窗口不会立刻按新屏幕重排，getDisplay() 还可能报主屏，但资源里的屏幕
     *    尺寸会跟着窗口走。背屏只有 227×139dp，主屏是 417×906dp，一下就能分开。
     *    （这一条是实测踩出来的：move-stack 之后活动记录的窗口边界还停在
     *    1200×2608，getDisplay() 也还报 0，于是宠物画面永远切不出来。）
     */
    private boolean onRear() {
        try {
            if (getDisplay() != null && getDisplay().getDisplayId() == REAR_DISPLAY) return true;
        } catch (Throwable ignored) { }
        try {
            return getResources().getConfiguration().screenHeightDp < 300;
        } catch (Throwable t) {
            return false;
        }
    }

    // ---------------------------------------------------------------- 宠物画面

    /** 建 WebView。只在真的要显示宠物时建一次。 */
    private void ensureWeb() {
        if (web != null) return;
        web = new WebView(this);
        web.setBackgroundColor(Color.BLACK);
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setUseWideViewPort(true);
        s.setLoadWithOverviewMode(true);
        s.setSupportZoom(false);
        // 离线副本是本地回环 http 页面；允许它跨源访问 8080，插着 USB 时
        // 离线副本也能自动连上电脑的桥接服务。
        s.setAllowFileAccess(true);
        s.setAllowFileAccessFromFileURLs(true);
        s.setAllowUniversalAccessFromFileURLs(true);
        // 启动时清一次缓存：既避免把上一版页面/错误响应留在里面
        // （遇到过 404 被缓存 24 小时），也省得改了页面还在看旧内容。
        try { web.clearCache(true); } catch (Throwable ignored) { }
        web.setWebViewClient(new WebViewClient() {
            @Override
            public void onPageFinished(WebView v, String url) {
                if (!mainError) pageLoaded = true;
                Log.i(TAG, "pageFinished " + url);
            }

            @Override
            public void onReceivedError(WebView v, WebResourceRequest req, WebResourceError err) {
                // 只有主文档失败才说明页面本身打不开；图片之类失败无所谓
                if (req != null && req.isForMainFrame() && !triedLocal) {
                    Log.w(TAG, "main frame error " + req.getUrl() + " :: " + err.getDescription());
                    mainError = true;
                    fallbackToLocal();
                } else if (req != null) {
                    Log.w(TAG, "resource error " + req.getUrl() + " :: " + err.getDescription());
                }
            }

            @Override
            public void onReceivedHttpError(WebView v, WebResourceRequest req, WebResourceResponse r) {
                if (req == null) return;
                Log.w(TAG, "http " + r.getStatusCode() + " " + req.getUrl());
                // 主文档返回 404/500 时 onReceivedError 不会触发（那只管网络层错误），
                // 于是页面会一直黑着、也不回退内置副本。这条补上。
                if (req.isForMainFrame() && r.getStatusCode() >= 400 && !triedLocal) {
                    mainError = true;
                    fallbackToLocal();
                }
            }

            @Override
            @SuppressWarnings("deprecation")
            public void onReceivedError(WebView v, int code, String desc, String failingUrl) {
                Log.w(TAG, "legacy error " + code + " " + desc + " " + failingUrl);
                // 旧回调会为**任何**资源调用（旧文档明确写了），只对一个 404 的图片
                // 就永久切到内置副本，反而把好好的远端页面丢掉。只认主文档。
                boolean mainDoc = false;
                try {
                    String cur = v != null && v.getUrl() != null ? v.getUrl() : "";
                    mainDoc = failingUrl == null || cur.isEmpty()
                            || failingUrl.equals(cur) || cur.startsWith(failingUrl);
                } catch (Throwable ignored) { }
                if (mainDoc && !triedLocal) {
                    mainError = true;
                    fallbackToLocal();
                }
            }
        });
        // 页面里的 console.* 全部打到 logcat（tag=rearpet），真机排查用
        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onConsoleMessage(ConsoleMessage m) {
                Log.i(TAG, "console[" + m.messageLevel() + "] " + m.message()
                        + " @" + m.lineNumber());
                return true;
            }
        });

        // Chrome 的 intensive throttling：页面一段时间没交互后，自己的 setTimeout
        // 会被压到每分钟一次。副作用很阴 —— 宠物会"冻"在最后一个状态上，
        // 之后服务端怎么改都不动（真机遇到过，排查了很久）。
        // 原生 Handler 不受这个节流影响，所以每秒踢一脚页面的轮询入口。
        startPollNudge();
        startBridgeProbe();
    }

    /**
     * 每秒驱动一次页面轮询。页面还没建好就跳过。
     *
     * 为什么必须由原生来推：页面自己的重试、超时、心跳统统建在 setTimeout 上，
     * 而那正是被节流的东西 —— 一旦请求挂住，连"取消它"的计时器都跑不起来，
     * 页面会永久停在 polling=true，形同死机。原生 Handler 是唯一可靠的时钟。
     *
     * 每个回执都带一份页面自报的状态（见 index.html 的 __petPoll）：
     *   polling / inflightMs —— 有没有请求卡住，卡了多久
     *   lastOkAgo            —— 上次成功往返距今多久（桥接断了也会变大，不代表卡死）
     *   breaks               —— 页面断路器救过自己几次
     * 有了这几项，logcat 里能直接看出"是页面冻住了"还是"只是电脑关机了"，
     * 不用再靠猜（上一版就是因为没有回执，nudge 停在哪一步都说不清）。
     */
    private void startPollNudge() {
        if (pollNudge != null) return;      // 只装一个，别重复叠加
        pollNudge = new Runnable() {
            @Override
            public void run() {
                nudgeCount++;

                // 上一脚有没有回话，用"回话时间 vs 踢出时间"判断，不依赖回调顺序
                if (lastNudgePostedAt > 0 && lastNudgeAckAt < lastNudgePostedAt) {
                    nudgeMissStreak++;
                } else {
                    nudgeMissStreak = 0;
                }
                lastNudgePostedAt = System.currentTimeMillis();

                try {
                    if (web != null) {
                        web.evaluateJavascript(NUDGE_JS, new ValueCallback<String>() {
                            @Override public void onReceiveValue(String v) {
                                nudgeAcked++;
                                lastNudgeAckAt = System.currentTimeMillis();
                                onNudgeReport(v);
                            }
                        });
                    }
                } catch (Throwable ignored) { }

                // 每 10 秒一行心跳；连续 3 脚没回话立刻连打几条，别等
                if (nudgeCount % 10 == 0) {
                    Log.i(TAG, "nudge #" + nudgeCount + " acked=" + nudgeAcked
                            + " streak=" + nudgeMissStreak + " " + lastNudgeReport);
                }
                if (nudgeMissStreak >= 3 && nudgeMissStreak <= 5) {
                    Log.w(TAG, "nudge unacked x" + nudgeMissStreak
                            + " (ui thread or webview stalled)");
                }
                // 踢了 15 脚一句都没回：先 reload 再说，这是最后的手段。
                // 但熄屏/背屏休眠时 WebView 的回调本来就回不来，这时的"没回执"
                // 不是僵死 —— 和另外两条 reload 一样，屏幕不亮就不重载。
                if (nudgeMissStreak >= 15) {
                    if (isInteractive()) maybeReload("no ack for 15+ nudges");
                    nudgeMissStreak = 0;
                }

                // 每 5 秒重申一次"全屏、没有状态栏"。
                // 背屏上宠物窗口拿不到焦点（mCurrentFocus=null），所以
                // onWindowFocusChanged 那条路根本不会触发 —— MIUI 一旦把
                // 状态栏/导航栏弹出来，就没人收回去了。
                if (petShown && nudgeCount % 5 == 0) {
                    try { hideSystemBars(); } catch (Throwable ignored) { }
                }

                ui.postDelayed(this, bridgeDownSeen ? 3000L : 1000L);
            }
        };
        ui.postDelayed(pollNudge, 1500);
    }

    /** 踢一脚：先取页面自报状态（只读），再驱动它轮询一次。两段用 | 分开。 */
    private static final String NUDGE_JS =
            "JSON.stringify(window.__petPoll ? window.__petPoll() : null)"
            + " + '|' + (window.__forcePoll ? window.__forcePoll() : 'no-hook')";

    private void onNudgeReport(String raw) {
        String v = jsUnquote(raw);
        if (v.length() == 0) return;
        lastNudgeReport = v;

        int bar = v.indexOf('|');
        String probe = bar > 0 ? v.substring(0, bar) : "";
        String kick = bar > 0 ? v.substring(bar + 1) : v;

        if (kick.contains("no-hook") || probe.equals("null")) {
            // 页面脚本没跑起来，或这是旧版内置副本 —— 踢也没用，留一条证据
            if (!noHookLogged) {
                noHookLogged = true;
                Log.w(TAG, "page has no poll hook: " + v);
            }
            return;
        }

        int breaks = numField(probe, "\"breaks\":");
        if (breaks > lastBreaks) {
            lastBreaks = breaks;
            Log.w(TAG, "page poll was stuck and the page itself broke free (breaks="
                    + breaks + ")");
        }

        // 只有"请求真的卡住了"才值得 reload。桥接断了（电脑关机）不算：
        // 请求会立刻失败、轮询继续，宠物该照常玩，不该被反复重置。
        int inflight = numField(probe, "\"inflightMs\":");
        int ago = numField(probe, "\"lastOkAgo\":");
        bridgeDownSeen = probe.contains("\"down\":true");

        // 记录"页面最近一次成功往返"的时间。WebView 的网络栈会自己卡死：
        // 页面里连新发的 fetch 都不返回，而手机 curl 桥接还是 200。
        // 这种时候页面自报的 inflight 会被断路器反复清零，上面的条件永远不成立，
        // 所以只能由原生这边拿"自己的健康探测"和它对比。
        if (ago >= 0 && ago <= 5) lastPageOkAt = System.currentTimeMillis();

        if (inflight > 20000) {
            // 同理：熄屏时请求会挂住，这时重载没有意义
            if (isInteractive()) maybeReload("request stuck " + inflight + "ms (lastOkAgo=" + ago + "s)");
        }
        maybeReloadWedged(ago);
    }

    /**
     * 页面网络栈卡死时重载。
     *
     * 判据：页面已经 25 秒没有一次成功往返，但**原生自己**探得到桥接。
     * 两者矛盾就说明是页面/WebView 那一侧坏了，重载是唯一出路。
     */
    private void maybeReloadWedged(int ago) {
        if (lastPageOkAt <= 0) return;
        // 预览页（?state=xxx）本来就不轮询，永远不会有"成功往返"——这时候
        // 按这条判据重载，等于拿预览页排查时它每 60 秒被刷一次。
        try {
            if (web != null && web.getUrl() != null && web.getUrl().contains("state=")) return;
        } catch (Throwable ignored) { }
        if (System.currentTimeMillis() - lastPageOkAt < 25000) return;
        if (!nativeBridgeOk) return;          // 电脑那边也不通，那就不是页面的问题
        // 屏幕黑了 / 不在前台时不判："熄屏后 WebView 的请求会挂住"是系统行为，
        // 这时候重载只会把页面反复打回起点，醒来还是那个画面。
        if (!isInteractive()) return;
        maybeReload("page wedged: no round-trip for " + ago + "s but native probe is OK");
        lastPageOkAt = System.currentTimeMillis();   // 别连着刷
    }

    /** 屏幕是否亮着且本 Activity 在前台。 */
    private boolean isInteractive() {
        try {
            android.os.PowerManager pm = (android.os.PowerManager)
                    getSystemService(android.content.Context.POWER_SERVICE);
            if (pm != null && !pm.isInteractive()) return false;
            if (!hasWindowFocus() && !petShown) return false;
            return true;
        } catch (Throwable t) {
            return true;
        }
    }

    /** 页面最近一次成功往返的本地时间（毫秒） */
    private volatile long lastPageOkAt = 0;
    /** 原生自己探到的桥接是否可达（后台线程更新，别在主线程发请求） */
    private volatile boolean nativeBridgeOk = false;

    /**
     * 后台线程：长轮询 /wait 把状态**推**进页面，而不是等页面轮询。
     *
     * 为什么要原生来做：WebView 自己那套网络栈在真机上卡死过（fetch 永不返回），
     * 而这条 Java 线程一直好使。它挂在 /wait 上（服务端最多压 20 秒），
     * 状态一变服务端立刻响应 → 这里 evaluateJavascript 调 window.__push(json)
     * → 页面毫秒级切状态，完全绕开 WebView 的网络栈。
     *
     * 顺带它也是健康信号：拿到响应就说明桥接可达，超时/异常就是不可达。
     */
    private void startBridgeProbe() {
        if (bridgeProbeThread != null) return;
        bridgeProbeThread = new Thread(new Runnable() {
            @Override public void run() {
                long since = 0;
                while (!isFinishing()) {
                    boolean ok = false;
                    long nextSince = since;
                    String body = null;
                    java.net.HttpURLConnection c = null;
                    try {
                        c = (java.net.HttpURLConnection) new java.net.URL(
                                "http://127.0.0.1:8080/wait?since=" + since + "&timeout=20000")
                                .openConnection();
                        c.setConnectTimeout(3000);
                        c.setReadTimeout(25000);
                        c.setUseCaches(false);
                        c.setRequestProperty("Connection", "close");
                        int code = c.getResponseCode();
                        ok = code == 200;
                        if (ok) {
                            java.io.InputStream in = c.getInputStream();
                            java.io.ByteArrayOutputStream bos = new java.io.ByteArrayOutputStream();
                            byte[] buf = new byte[1024];
                            int n;
                            while ((n = in.read(buf)) > 0) bos.write(buf, 0, n);
                            in.close();
                            body = bos.toString("UTF-8");
                        }
                    } catch (Throwable ignored) {
                    } finally {
                        if (c != null) c.disconnect();
                    }

                    if (ok != nativeBridgeOk) {
                        nativeBridgeOk = ok;
                        Log.i(TAG, "native probe: bridge " + (ok ? "reachable" : "unreachable"));
                    }

                    if (ok && body != null) {
                        // 从响应里读回 seq，下一次带上它（服务端据此判断"变没变"）
                        long seq = jsonLong(body, "\"seq\":");
                        if (seq > 0) nextSince = seq;
                        if (body.contains("\"changed\":true") && web != null) {
                            final String js = "window.__push ? window.__push(" + body + ") : 'no-hook'";
                            ui.post(new Runnable() {
                                @Override public void run() {
                                    try { if (web != null) web.evaluateJavascript(js, null); }
                                    catch (Throwable ignored) { }
                                }
                            });
                        }
                    } else {
                        // 连不上：别转成疯狂重试，等一下再说
                        try { Thread.sleep(2000); } catch (InterruptedException e) { return; }
                    }
                    since = nextSince;
                }
            }
        }, "rearpet-push");
        bridgeProbeThread.setDaemon(true);
        bridgeProbeThread.start();
    }

    /** 从 JSON 文本里抠一个 long 字段（只用于读 seq，不值得引入 JSON 库）。 */
    private static long jsonLong(String json, String key) {
        int i = json.indexOf(key);
        if (i < 0) return -1;
        i += key.length();
        int j = i;
        while (j < json.length()) {
            char ch = json.charAt(j);
            if (ch == '-' || (ch >= '0' && ch <= '9')) j++;
            else break;
        }
        try { return Long.parseLong(json.substring(i, j)); } catch (Exception e) { return -1; }
    }

    /**
     * 页面僵死时由原生重载它。一分钟最多救一次，避免来回抖。
     * 重建的代价是宠物回到 idle（视频走缓存，很快），但换来的是它不会永久冻住。
     */
    private void maybeReload(String why) {
        long now = System.currentTimeMillis();
        if (now - lastStaleReload < 60000) return;
        lastStaleReload = now;
        Log.w(TAG, "reloading webview: " + why);
        try { if (web != null) web.reload(); } catch (Throwable ignored) { }
    }

    /** evaluateJavascript 回来的是 JSON 字符串字面量（带引号、转义），还原成文本。 */
    private static String jsUnquote(String v) {
        if (v == null) return "";
        if (v.length() >= 2 && v.charAt(0) == '"' && v.charAt(v.length() - 1) == '"') {
            v = v.substring(1, v.length() - 1);
        }
        StringBuilder sb = new StringBuilder(v.length());
        for (int i = 0; i < v.length(); i++) {
            char c = v.charAt(i);
            if (c == '\\' && i + 1 < v.length()) {
                char n = v.charAt(++i);
                if (n == 'n') sb.append('\n');
                else if (n == 't') sb.append('\t');
                else sb.append(n);
            } else {
                sb.append(c);
            }
        }
        return sb.toString();
    }

    /** 从 {"breaks":3,...} 这种文本里取一个整数字段；取不到返回 -1。 */
    private static int numField(String json, String key) {
        int i = json.indexOf(key);
        if (i < 0) return -1;
        i += key.length();
        int j = i;
        while (j < json.length()) {
            char c = json.charAt(j);
            if (c == '-' || (c >= '0' && c <= '9')) j++;
            else break;
        }
        try { return Integer.parseInt(json.substring(i, j)); } catch (Exception e) { return -1; }
    }

    /** 显示宠物（只在背屏上调）。 */
    private void showPet() {
        if (petShown) return;
        petShown = true;
        ensureWeb();
        setContentView(web);
        hideSystemBars();     // DecorView 建好之后才能取 insets controller
        // 只在"还没开始加载"或"当前不是目标页"时才 loadUrl。
        // 以前每次都调，于是宠物被官方桌面挤下去再回来就整页重载：
        // 待机视频从头开始、working 重走一遍 intro、拖动位置和气泡全丢。
        String cur = null;
        try { cur = web.getUrl(); } catch (Throwable ignored) { }
        if (cur == null || !cur.contains("/pet/index.html")) {
            loadRemote();
        } else {
            Log.i(TAG, "showPet: reuse loaded page " + cur);
        }
    }

    // ---------------------------------------------------- 主屏：不画宠物，请求搬家

    /**
     * 在主屏上被点开时的处理。
     *
     * 为什么要有这段：App 只能"启动到某块屏"，没法把自己已经存在的任务挪到另一块屏；
     * 而"启动到背屏"在背屏睡着时会被系统直接拒掉（am start -W 回 unknown error 102）。
     * 所以主屏上先显示一行提示，然后同时走两条路：
     *   1) 自己再发起一次带 setLaunchDisplayId(1) 的启动（背屏醒着时能成，不依赖守护进程）；
     *   2) 在 App 私有目录里写一个请求文件，手机上的 petd.sh 看到会用
     *      `am display move-stack` 把整个任务搬过去（背屏睡着时唯一可行的路）。
     * 之后每 400ms 看一眼自己被搬到哪块屏了，一旦到了背屏就换成宠物画面。
     */
    private void offerRelocate() {
        petShown = false;
        setContentView(buildHint());
        trySelfLaunchToRear();
        writeRelocateRequest();
        restartPollDisplay();
    }

    private TextView hintView;

    private TextView buildHint() {
        if (hintView != null) return hintView;
        TextView t = new TextView(this);
        t.setBackgroundColor(Color.BLACK);
        t.setTextColor(0xFF9FB6D6);
        t.setGravity(Gravity.CENTER);
        t.setTextSize(TypedValue.COMPLEX_UNIT_SP, 16);
        t.setPadding(60, 0, 60, 0);
        t.setText("本鲸在背屏上\n\n双击后屏唤醒我，就会出现在那里\n\n（正在把你转到背屏…）");
        hintView = t;
        return t;
    }

    private void trySelfLaunchToRear() {
        try {
            Intent i = new Intent(this, MainActivity.class);
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
            android.app.ActivityOptions o = android.app.ActivityOptions.makeBasic();
            o.setLaunchDisplayId(REAR_DISPLAY);
            startActivity(i, o.toBundle());
            Log.i(TAG, "relocate: 自己试投背屏");
        } catch (Throwable t) {
            Log.w(TAG, "relocate: 自己投屏失败", t);
        }
    }

    /** 写请求文件给 petd.sh（它在 /data/local/tmp/petd.sh，按秒盯着这个文件）。 */
    private void writeRelocateRequest() {
        File dir = null;
        try { dir = getExternalFilesDir(null); } catch (Throwable ignored) { }
        if (dir == null) {
            Log.w(TAG, "relocate: 没有外部私有目录，跳过请求文件");
            return;
        }
        File f = new File(dir, "relocate");
        try {
            // 原子替换：petd 每秒会 cat 一次这个文件再删掉，直接截断重写可能被它
            // 读到半个（甚至空的）内容，那一次搬家请求就丢了。
            File tmp = new File(dir, "relocate.tmp");
            FileOutputStream out = new FileOutputStream(tmp, false);
            out.write(String.valueOf(System.currentTimeMillis()).getBytes("UTF-8"));
            out.close();
            if (!tmp.renameTo(f)) {
                FileOutputStream o2 = new FileOutputStream(f, false);
                o2.write(String.valueOf(System.currentTimeMillis()).getBytes("UTF-8"));
                o2.close();
            }
            Log.i(TAG, "relocate: 已写请求文件 " + f.getAbsolutePath());
        } catch (Throwable t) {
            Log.w(TAG, "relocate: 写请求文件失败", t);
        }
    }

    private final Runnable pollDisplay = new Runnable() {
        @Override
        public void run() {
            if (isFinishing() || isDestroyed()) return;
            pollCount++;
            if (onRear()) {
                Log.i(TAG, "relocate: 已经在背屏上了，切宠物画面");
                showPet();
                return;
            }
            if (pollCount > 150) {      // ~60 秒还没搬过去，就别一直轮询了
                Log.w(TAG, "relocate: 等不到背屏，停止轮询");
                if (hintView != null) {
                    hintView.setText("本鲸在背屏上\n\n双击后屏唤醒我，就会出现在那里");
                }
                return;
            }
            ui.postDelayed(this, 400);
        }
    };

    private int pollCount = 0;

    /** 重新开始一轮"等自己被搬到背屏"：计数必须清零，否则第二次一分钟预算一上来就被用光。 */
    private void restartPollDisplay() {
        pollCount = 0;
        ui.removeCallbacks(pollDisplay);   // 同一个 Runnable 可能已经挂着一条自续期链
        ui.postDelayed(pollDisplay, 400);
    }

    /** 屏幕/尺寸变了就重新判断一次该显示提示还是宠物。 */
    private void syncDisplay() {
        boolean rear = onRear();
        Log.i(TAG, "syncDisplay rear=" + rear + " petShown=" + petShown);
        if (rear) {
            ui.removeCallbacks(lostCheck);
            if (!petShown) showPet();
        } else if (petShown) {
            // 不能立刻跳回"请求搬家"：宠物被挪回背屏时会短暂经过主屏
            // （daemon 的 raise_pet 是搬出去再搬回来），这条通知会在那一下触发。
            // 等 2 秒仍然不在背屏，才算真的被挤到主屏上了。
            ui.removeCallbacks(lostCheck);
            ui.postDelayed(lostCheck, 2000);
        }
    }

    private final Runnable lostCheck = new Runnable() {
        @Override
        public void run() {
            if (!onRear() && petShown) {
                Log.i(TAG, "lostCheck: 真的不在背屏了");
                petShown = false;
                offerRelocate();
            }
        }
    };

    // ---------------------------------------------------------------- 广播指令

    /**
     * 生成本次进程的广播口令并写到 App 私有目录（<external files>/.bcast.token）。
     *
     * 为什么要它：接收器必须是 RECEIVER_EXPORTED 的（petd 用 `am broadcast` 发，
     * 普通 shell 进不了 NOT_EXPORTED 的接收器），于是任何第三方 App 都能发同名广播。
     * EVAL 那条分支会在宠物 WebView 里执行任意 JS，同源就能调 127.0.0.1:8080 的
     * /set /poke /cmd —— 必须挡住。口令文件只有本 App 和 adb shell 读得到。
     */
    private void writeBcastToken() {
        try {
            byte[] b = new byte[16];
            new java.security.SecureRandom().nextBytes(b);
            StringBuilder sb = new StringBuilder();
            for (byte x : b) sb.append(String.format("%02x", x));
            bcastToken = sb.toString();
            java.io.File dir = getExternalFilesDir(null);
            if (dir != null) {
                java.io.File f = new java.io.File(dir, ".bcast.token");
                java.io.FileOutputStream out = new java.io.FileOutputStream(f, false);
                out.write(bcastToken.getBytes("UTF-8"));
                out.close();
                // 让 shell 也能读（默认 600 只有 app 自己可读，shell 是 root 组未必可读）
                f.setReadable(true, false);
                Log.i(TAG, "broadcast token written to " + f.getAbsolutePath());
            }
        } catch (Throwable t) {
            Log.w(TAG, "broadcast token write failed", t);
        }
    }

    private void registerRx() {
        rx = new BroadcastReceiver() {
            @Override
            public void onReceive(Context c, Intent i) {
                String a = i.getAction();
                if (a == null) return;
                // 这些广播是 RECEIVER_EXPORTED 的（petd 用 am broadcast 发，没有系统签名
                // 就发不进 NOT_EXPORTED 的接收器）。不收口令的话，手机上任何第三方 App
                // 都能 sendBroadcast 一条 EVAL 在宠物 WebView 里执行任意 JS ——
                // 那个页面同源能访问 127.0.0.1:8080 的 /set /poke /cmd。
                // 口令写在本 App 私有目录里：adb shell 读得到（够调试用），别的 App 读不到。
                String given = i.getStringExtra("token");
                if (bcastToken == null || given == null || !bcastToken.equals(given)) {
                    Log.w(TAG, "broadcast rejected (bad token): " + a
                            + " from " + i.getPackage());
                    return;
                }
                if ("com.rearpet.pet.RELOAD".equals(a)) {
                    ensureWeb();
                    if (web != null) loadRemote();      // 重新试电脑上的桥接服务
                } else if ("com.rearpet.pet.LOCAL".equals(a)) {
                    ensureWeb();
                    loadLocal();                        // 强制用 APK 内置副本
                } else if ("com.rearpet.pet.URL".equals(a)) {
                    String u = i.getStringExtra("u");
                    if (u != null && u.length() > 0 && web != null) web.loadUrl(u);
                } else if ("com.rearpet.pet.EVAL".equals(a)) {
                    String js = i.getStringExtra("js");
                    if (js != null && web != null) web.evaluateJavascript(js, null);
                } else if ("com.rearpet.pet.BACK".equals(a)) {
                    // 「双指下滑」：自己退到后台，把 1 号屏让给官方背屏。
                    //
                    // 为什么不让 petd.sh 直接用 am start 去拉官方桌面：官方桌面
                    // (com.xiaomi.subscreencenter) 是 1 号屏的 home，Android 不允许
                    // 普通 app 之上再"启动"一个 home（am start 只回一句
                    // "Activity not started, its current task has been brought to
                    // the front"，画面一点不变）。而 app 自己退到后台是永远允许的，
                    // 退下去露出来的正好就是那块 home。
                    // nonRoot 传 false：本 activity 就是这个任务的根。
                    boolean ok = moveTaskToBack(false);
                    Log.i(TAG, "BACK moveTaskToBack -> " + ok);
                }
            }
        };
        IntentFilter f = new IntentFilter();
        f.addAction("com.rearpet.pet.RELOAD");
        f.addAction("com.rearpet.pet.LOCAL");
        f.addAction("com.rearpet.pet.URL");
        f.addAction("com.rearpet.pet.EVAL");
        f.addAction("com.rearpet.pet.BACK");
        if (Build.VERSION.SDK_INT >= 33) {
            registerReceiver(rx, f, Context.RECEIVER_EXPORTED);
        } else {
            registerReceiver(rx, f);
        }
    }

    // ---------------------------------------------------------------- 页面加载

    /** 先试电脑上的桥接服务；连不上（或超时）就退回 APK 内置副本 */
    private void loadRemote() {
        if (web == null) return;
        pageLoaded = false;
        mainError = false;
        triedLocal = false;
        web.loadUrl(REMOTE_URL);
        web.removeCallbacks(remoteTimeout);
        web.postDelayed(remoteTimeout, REMOTE_TIMEOUT_MS);
    }

    private void loadLocal() {
        // 先确认内置副本真的可用，再决定"已经退过了"。否则 localUrl 为 null 时
        // 会先把 triedLocal 置 true，回退链就此永久断掉：页面既没远端也没本地，
        // 而且 fallbackToLocal() 因为 triedLocal 早已短路，只能手动广播救回来。
        String u = localUrl;
        if (u == null) {
            Log.e(TAG, "local asset server not ready - retrying remote instead of dying");
            mainError = false;
            pageLoaded = false;
            if (web != null) loadRemote();   // 本地没起来就再试远端，别让背屏黑着
            return;
        }
        triedLocal = true;
        mainError = false;
        pageLoaded = false;
        if (web == null) return;
        web.removeCallbacks(remoteTimeout);
        // 带一个随进程变化的参数：避免命中上一版（或被缓存过的）响应。
        // 之前 404 响应漏了 no-store，被 WebView 缓存了 24 小时，服务端明明
        // 已经修好，WebView 还在用缓存里的 404。加上它就不会再踩。
        u = u + "?v=" + bootNonce;
        Log.i(TAG, "loading local " + u);
        web.loadUrl(u);
    }

    private void fallbackToLocal() {
        if (triedLocal) return;
        loadLocal();
    }

    /** 电脑那边连不上（拒绝连接也可能拖很久），超时兜底 */
    private final Runnable remoteTimeout = new Runnable() {
        @Override
        public void run() {
            if (!pageLoaded && !triedLocal) fallbackToLocal();
        }
    };

    /*
     * 这里原来有一段「自己抢回前台」的逻辑（AppTask.moveToFront + 每 600ms 一次
     * 的看门狗 + 失焦后 200ms 抢回）。它已经被删掉，原因有三个：
     *
     *  1. 从后台给自己提权启动会被系统拦掉，日志里是
     *     "Background activity launch blocked"；
     *  2. 更关键的是它会和官方背屏**互相抢**：官方桌面一上来，宠物 200ms 内又把
     *     自己提回去，于是「双指下滑看官方背屏」永远退不出去，两边每秒互殴；
     *  3. 抢的过程会让 1 号屏反复重排，肉眼就是背屏在闪。
     *
     * 现在前台的争夺全部交给手机上的 petd.sh（shell 身份，用 am start --display 1），
     * 而且只在「想看的宠物」时才抢；App 只负责把宠物画出来，不碰任务顺序。
     */

    @SuppressWarnings("deprecation")
    private void hideSystemBars() {
        try {
            WindowManager.LayoutParams lp = getWindow().getAttributes();
            lp.flags |= WindowManager.LayoutParams.FLAG_FULLSCREEN;
            getWindow().setAttributes(lp);

            if (Build.VERSION.SDK_INT >= 30) {
                getWindow().setDecorFitsSystemWindows(false);
                View decor = getWindow().getDecorView();
                WindowInsetsController c = decor.getWindowInsetsController();
                if (c != null) {
                    c.hide(WindowInsets.Type.statusBars() | WindowInsets.Type.navigationBars());
                    c.setSystemBarsBehavior(
                            WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
                }
            } else {
                View d = getWindow().getDecorView();
                d.setSystemUiVisibility(
                        View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                                | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
                                | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                                | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                                | View.SYSTEM_UI_FLAG_FULLSCREEN
                                | View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY);
            }
        } catch (Throwable ignored) {
            // 沉浸式失败不该让宠物挂掉
        }
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus) {
            syncDisplay();
            if (petShown) {
                // 回到前台时把状态栏/导航栏重新藏起来（背屏没有状态栏）
                hideSystemBars();
            }
        }
    }

    @Override
    public void onConfigurationChanged(android.content.res.Configuration cfg) {
        super.onConfigurationChanged(cfg);
        // 任务被搬到背屏（或搬回主屏）时窗口配置会变，这是最快的一次通知
        syncDisplay();
    }

    @Override
    @SuppressWarnings("deprecation")
    public void onBackPressed() {
        // 背屏上不给退出；在主屏上的提示页允许返回（否则会把用户困住）
        if (!petShown) {
            super.onBackPressed();
        }
    }

    @Override
    protected void onDestroy() {
        ui.removeCallbacksAndMessages(null);
        try { unregisterReceiver(rx); } catch (Exception ignored) { }
        // 必须自己拆 WebView：页面里有 0.8 秒一次的轮询、心跳 setInterval、
        // 视频解码，Activity 销毁后它们会继续跑（还反向持有已销毁的 Activity）。
        // 以前就是这么漏的 —— 多次进出后会有好几份页面同时打同一个桥接。
        try {
            if (web != null) {
                web.loadUrl("about:blank");   // 先停掉页面脚本
                web.destroy();
            }
        } catch (Throwable t) {
            Log.w(TAG, "web.destroy failed", t);
        } finally {
            web = null;
        }
        // 本地资源服务是静态单例，端口不会自己释放
        try { LocalAssets.stop(); } catch (Throwable t) {
            Log.w(TAG, "LocalAssets.stop failed", t);
        }
        super.onDestroy();
    }
}
