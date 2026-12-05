package com.rearpet.pet;

import android.app.Activity;
import android.content.Intent;
import android.os.Bundle;
import android.util.Log;
import android.widget.Toast;

import java.io.File;
import java.io.FileOutputStream;

/**
 * 桌面图标点进来落到这里。
 *
 * 目的：**主屏上永远不出现宠物画面**。
 * 宠物只属于背屏（display 1），而 App 自己没法把"已经存在"的任务挪到另一块屏，
 * "启动到背屏"在背屏睡着时又会被系统拒掉（am start 回 unknown error 102）。
 * 所以图标这里只做一件事：把「请把我搬到背屏」写成请求文件，然后立刻退出。
 * 手机上常驻的 petd.sh 会看到这个文件，用 am display move-stack 把宠物任务搬到
 * 背屏（背屏睡着时这条也有效）。真的搬不过去时，弹个提示告诉用户去双击后屏。
 */
public class Launcher extends Activity {

    private static final String TAG = "rearpet";

    @Override
    protected void onCreate(Bundle b) {
        super.onCreate(b);
        boolean wrote = false;
        try {
            File dir = getExternalFilesDir(null);
            if (dir != null) {
                // 原子替换：petd 每秒 cat 一次再 rm，直接截断重写会让它读到半个文件
                // （甚至正好读到空内容），请求就丢了。先写临时文件再 rename。
                File f = new File(dir, "relocate");
                File tmp = new File(dir, "relocate.tmp");
                FileOutputStream out = new FileOutputStream(tmp, false);
                out.write(String.valueOf(System.currentTimeMillis()).getBytes("UTF-8"));
                out.close();
                wrote = tmp.renameTo(f);
                if (!wrote) {                       // rename 失败就退回直接写
                    FileOutputStream o2 = new FileOutputStream(f, false);
                    o2.write(String.valueOf(System.currentTimeMillis()).getBytes("UTF-8"));
                    o2.close();
                    wrote = true;
                }
                Log.i(TAG, "launcher: 已写搬家请求 " + f.getAbsolutePath());
            }
        } catch (Throwable t) {
            Log.w(TAG, "launcher: 写请求失败", t);
        }
        try {
            Toast.makeText(this,
                    "本鲸在背屏上 · 双击后屏就能看到我",
                    Toast.LENGTH_SHORT).show();
        } catch (Throwable ignored) { }
        if (!wrote) Log.w(TAG, "launcher: 没写成请求，背屏可能也起不来");

        // 以前这里写完请求就 finish()，于是：没有 petd（电脑没开机 / 拔线 /
        // 手机重启后守护没恢复）时，App 根本打不开 —— 内置离线副本等于不存在。
        // 现在自己也把 MainActivity 拉起来：它在主屏只显示一行提示，同时继续
        // 请求搬家；远端桥接连不上时会自动落到离线副本，至少能看到宠物。
        try {
            Intent i = new Intent(this, MainActivity.class);
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
            startActivity(i);
            Log.i(TAG, "launcher: 已拉起 MainActivity");
        } catch (Throwable t) {
            Log.w(TAG, "launcher: 拉起 MainActivity 失败", t);
        }
        finish();
    }
}
