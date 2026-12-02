package com.rearpet.pet;

import android.content.res.AssetManager;

import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URLDecoder;

/**
 * 一个只监听回环地址的极简静态文件服务，把 APK 里的 assets/pet 用 http 提供出去。
 *
 * 为什么不用 file:///android_asset：
 *   实测新版 WebView 打开 file:///android_asset/pet/index.html 直接报
 *   net::ERR_FILE_NOT_FOUND（资源确实在 APK 里），而且 file:// 页面的
 *   fetch 跨源访问桥接服务也不可靠。
 * 走本地 http 之后，内置副本和电脑上的桥接服务是**同一种来源**，
 * 相对路径、fetch、缓存行为全部一致，拔插 USB 只是桥接地址通不通的区别。
 */
public class LocalAssets {

    /** 实际绑定的端口（8090 被占用会往后顺延） */
    public static volatile int port = 0;

    private static ServerSocket server;
    private static volatile boolean running = false;

    private final AssetManager am;
    private final String root;      // assets 下的目录名，例如 "pet"
    private boolean loggedFirst = false;
    private boolean pathsLogged = false;

    public LocalAssets(AssetManager am, String root) {
        this.am = am;
        this.root = root;
    }

    /**
     * 停服务并把端口还回去。Activity 销毁时必须调 —— 否则这个静态单例会一直
     * 占着 809x，下一个 Activity 实例起服务时会顺延到下一个端口，越积越多。
     */
    public static void stop() {
        running = false;
        try { if (server != null) server.close(); } catch (IOException ignored) { }
        server = null;
    }

    /** 同步绑定端口并起后台线程；返回是否成功 */
    public boolean start() {
        if (running) return true;
        for (int p = 8090; p < 8100; p++) {
            try {
                ServerSocket s = new ServerSocket();
                s.setReuseAddress(true);
                s.bind(new InetSocketAddress(InetAddress.getByName("127.0.0.1"), p), 16);
                server = s;
                port = p;
                break;
            } catch (IOException ignored) {
                // 端口被占，试下一个
            }
        }
        if (server == null) return false;
        running = true;
        Thread t = new Thread(new Runnable() {
            @Override public void run() { loop(); }
        }, "rearpet-assets");
        t.setDaemon(true);
        t.start();
        return true;
    }

    private void loop() {
        while (running) {
            Socket sock;
            try {
                sock = server.accept();
            } catch (IOException e) {
                if (!running) break;
                continue;
            }
            try {
                // 读超时必须有：只有单线程 accept，一个"连上但不发字节"的连接
                // （预连接、半开连接、被挂起的 WebView 请求）会把 readLine 卡死，
                // accept 再也回不来，离线副本的图片/视频全部加载不出来。
                sock.setSoTimeout(5000);
                handle(sock);
            } catch (Throwable ignored) {
                // 单个请求出错不能让服务停摆
            } finally {
                try { sock.close(); } catch (IOException ignored) { }
            }
        }
    }

    private void handle(Socket sock) throws IOException {
        InputStream in = sock.getInputStream();
        BufferedReader r = new BufferedReader(new InputStreamReader(in, "UTF-8"));
        String requestLine = r.readLine();
        if (requestLine == null) return;
        String h;
        String rangeHeader = null;
        while ((h = r.readLine()) != null && h.length() > 0) {
            // 只留 Range：<video> 会拿它来分片拉流，其余头丢掉
            if (h.regionMatches(true, 0, "Range:", 0, 6)) {
                rangeHeader = h.substring(6).trim();
            }
        }

        String[] parts = requestLine.split(" ");
        if (parts.length < 2) return;
        String path = parts[1];
        int q = path.indexOf('?');
        if (q >= 0) path = path.substring(0, q);
        if (path.length() == 0 || "/".equals(path)) path = "/index.html";
        try {
            path = URLDecoder.decode(path, "UTF-8");
        } catch (Exception ignored) { }

        if (path.contains("..")) {
            send(sock, 403, "text/plain; charset=utf-8", "forbidden".getBytes("UTF-8"), true);
            return;
        }

        byte[] body = null;
        String used = null;
        String[] cands = new String[] {
                root + path,              // pet/index.html
                root + "/" + path.substring(1),  // 同上，防御 path 没前导斜杠
                "assets/" + root + path,  // 有些构建会把 assets 前缀也带进来
        };
        for (String c : cands) {
            try {
                InputStream a = am.open(c);
                body = readAll(a);
                a.close();
                used = c;
                break;
            } catch (Exception ignored) { }
        }
        if (body == null) {
            if (!pathsLogged) {
                pathsLogged = true;
                try {
                    String[] top = am.list("");
                    String[] pet = am.list(root);
                    android.util.Log.w("rearpet", "ASSET 打开失败 path=" + path
                            + " root=" + root + " list(\"\")=" + java.util.Arrays.toString(top)
                            + " list(" + root + ")=" + java.util.Arrays.toString(pet));
                } catch (Exception e) {
                    android.util.Log.w("rearpet", "ASSET list 失败 " + e);
                }
            }
            send(sock, 404, "text/plain; charset=utf-8", "not found".getBytes("UTF-8"), true);
            return;
        }
        if (!loggedFirst) {
            loggedFirst = true;
            android.util.Log.i("rearpet", "ASSET served " + path + " via " + used
                    + " (" + body.length + " bytes)");
        }
        boolean noCache = path.endsWith(".html");
        String type = mime(path);
        // 视频走 206 分片：MediaPlayer 靠它 seek / 循环；资产才 1MB，整读再切片最省事
        if (rangeHeader != null && type.startsWith("video/")) {
            sendRange(sock, type, body, rangeHeader, noCache);
            return;
        }
        send(sock, 200, type, body, noCache);
    }

    /** 只支持单段 bytes=start-end（含 open 端），够 MediaPlayer 用了。 */
    private static void sendRange(Socket sock, String type, byte[] body,
                                  String rangeHeader, boolean noCache) throws IOException {
        int total = body.length;
        int start = 0, end = total - 1;
        String spec = rangeHeader;
        if (spec.regionMatches(true, 0, "bytes=", 0, 6)) spec = spec.substring(6);
        int dash = spec.indexOf('-');
        if (dash >= 0) {
            try {
                String a = spec.substring(0, dash).trim();
                if (a.length() > 0) start = Integer.parseInt(a);
            } catch (Exception ignored) { }
            try {
                String b = spec.substring(dash + 1).trim();
                if (b.length() > 0) end = Integer.parseInt(b);
            } catch (Exception ignored) { }
        }
        if (start < 0) start = 0;
        if (end >= total) end = total - 1;
        if (start > end) { start = 0; end = total - 1; }

        OutputStream o = sock.getOutputStream();
        StringBuilder sb = new StringBuilder();
        sb.append("HTTP/1.1 206 Partial Content\r\n");
        sb.append("Content-Type: ").append(type).append("\r\n");
        sb.append("Content-Length: ").append(end - start + 1).append("\r\n");
        sb.append("Content-Range: bytes ").append(start).append('-').append(end)
                .append('/').append(total).append("\r\n");
        sb.append("Accept-Ranges: bytes\r\n");
        sb.append("Access-Control-Allow-Origin: *\r\n");
        sb.append("Cache-Control: ").append(noCache ? "no-store" : "max-age=86400").append("\r\n");
        sb.append("Connection: close\r\n\r\n");
        o.write(sb.toString().getBytes("UTF-8"));
        o.write(body, start, end - start + 1);
        o.flush();
    }

    private static void send(Socket sock, int code, String type, byte[] body, boolean noCache)
            throws IOException {
        OutputStream o = sock.getOutputStream();
        StringBuilder sb = new StringBuilder();
        sb.append("HTTP/1.1 ").append(code).append(' ')
                .append(code == 200 ? "OK" : code == 404 ? "Not Found" : "Forbidden").append("\r\n");
        sb.append("Content-Type: ").append(type).append("\r\n");
        sb.append("Content-Length: ").append(body.length).append("\r\n");
        // 桥接服务在另一个端口，显式放开跨源，行为与电脑端一致
        sb.append("Access-Control-Allow-Origin: *\r\n");
        sb.append("Cache-Control: ").append(noCache ? "no-store" : "max-age=86400").append("\r\n");
        sb.append("Connection: close\r\n\r\n");
        o.write(sb.toString().getBytes("UTF-8"));
        o.write(body);
        o.flush();
    }

    private static String mime(String path) {
        String p = path.toLowerCase();
        if (p.endsWith(".html") || p.endsWith(".htm")) return "text/html; charset=utf-8";
        if (p.endsWith(".png")) return "image/png";
        if (p.endsWith(".jpg") || p.endsWith(".jpeg")) return "image/jpeg";
        if (p.endsWith(".webp")) return "image/webp";
        if (p.endsWith(".svg")) return "image/svg+xml";
        // 干活场景的循环视频：少这两条会退到 octet-stream，<video> 直接不播
        if (p.endsWith(".mp4")) return "video/mp4";
        if (p.endsWith(".webm")) return "video/webm";
        if (p.endsWith(".json")) return "application/json; charset=utf-8";
        if (p.endsWith(".css")) return "text/css; charset=utf-8";
        if (p.endsWith(".js")) return "application/javascript; charset=utf-8";
        return "application/octet-stream";
    }

    private static byte[] readAll(InputStream in) throws IOException {
        ByteArrayOutputStream bo = new ByteArrayOutputStream(64 * 1024);
        byte[] buf = new byte[16 * 1024];
        int n;
        while ((n = in.read(buf)) > 0) bo.write(buf, 0, n);
        return bo.toByteArray();
    }
}
