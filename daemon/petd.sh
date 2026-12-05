#!/system/bin/sh
# petd.sh - 背屏宠物守护进程（在手机上以 shell 身份常驻）
#
# 为什么需要它：
#   手机侧只有一个普通 App，没有 root、没有 Shizuku、也没法自己把窗口提到最前
#   （App 从后台 startActivity 会被系统直接拦掉，日志里是
#   "Background activity launch blocked"）。而下面两件事必须在 App 之外做：
#     1) 宠物被官方背屏桌面挤掉后，把它拉回 1 号屏；
#     2) 官方背屏在台前时，也仍然能收到「双指上滑」把宠物叫回来。
#   所以由一个 shell 进程负责，App 只管画宠物。
#
# 它做的事（只碰 1 号屏，绝不碰主屏 display 0）：
#   A. 手势：背屏双指下滑 -> 官方背屏；背屏双指上滑 -> 宠物
#   B. 回收：官方背屏抢到 1 号屏前台时，按当前模式决定要不要把宠物拉回来
#
# 对手机正常功能的影响，设计上压到最小：
#   - **不 kill 任何不属于本脚本的进程**。--kill 只清自己登记的那几个 pid。
#   - **自动回收（auto）绝不做 move-stack 往返**，所以永远不会闪屏。
#     唯一会闪一下的动作是用户自己双指上滑（force），那是用户明确要求的。
#   - 只在 /data/local/tmp 下写自己的几个小文件，不改系统设置、不碰别的应用。
#   - 读取触摸和 logcat 都是只读旁路，不会消费事件，不影响正常触摸/系统日志。
#
# 旧版本的做法是 move-stack 到主屏再 move-stack 回背屏，宠物会在主屏上整屏
# 出现约 0.35 秒 —— 那就是「正常使用手机时闪屏」的真正原因，已彻底去掉。
#
# 启动方式见 install.ps1；日志在 /data/local/tmp/petd.log

PKG=com.rearpet.pet
ACT="$PKG/.MainActivity"
# 官方背屏桌面。它是 1 号屏的 home，普通 app 没法把它"启动"到自己头上，
# 所以这里只留作对照：让出背屏是通知 App 自己退后台（见 show_official）。
OFFICIAL_PKG=com.xiaomi.subscreencenter
OFFICIAL="$OFFICIAL_PKG/.SubScreenLauncher"
TOUCH_NAME=Xiaomi_Touch_Input_1   # 背屏那块触摸屏的 input 设备名
REAR=1                        # 背屏的 displayId
MODE=/data/local/tmp/pet.mode
LOGF=/data/local/tmp/petd.log
GEST=/data/local/tmp/petgest.sh
PIDF=/data/local/tmp/petd.pid
KIDS=/data/local/tmp/petd.kids
LASTF=/data/local/tmp/petd.last
CNTF=/data/local/tmp/petd.fights
CNT_AT=/data/local/tmp/petd.fights.at
# 单实例锁（--kill 分支也要用到，所以定义必须在它前面）
LOCKD=/data/local/tmp/petd.lockdir
# App 的「请把我搬到背屏」请求文件（App 写、这里读并删除）
REQ=/storage/emulated/0/Android/data/com.rearpet.pet/files/relocate
# 「用户主动停用」标记。放在 App 私有目录（重启不会被清），
# PC 端的 autorecover.ps1 看到它就不会自动把 daemon 拉起来。
PAUSEF=/storage/emulated/0/Android/data/com.rearpet.pet/files/paused

# 按名字找触摸设备节点。
# 注意：/dev/input/eventN 的编号**每次重启都会变**，不能写死。
# （曾经写死 event6，重启后 event6 变成了 cs40l26_input 触感驱动，
#   手势就彻底收不到了。）
find_touch() {
    getevent -pl 2>/dev/null |
        awk -v want="$TOUCH_NAME" '
            /^add device/ { dev = $4 }
            /name:/ { if (index($0, want) > 0) { print dev; exit } }
        '
}

log() {
    echo "$(date '+%m-%d %H:%M:%S') $*" >> "$LOGF"
}

getmode() {
    cat "$MODE" 2>/dev/null || echo pet
}

setmode() {
    echo "$1" > "$MODE"
}

# 冷却：同一种动作 N 秒内只做一次（一次滑动会报很多帧）
#
# 注意：不同来源的冷却必须用不同的时间戳文件。以前手势和回收共用一个
# $LASTF，结果是——刚因为"官方把宠物压下去"做过一次回收，用户随手双指
# 上滑会被回收的冷却窗口吞掉（手势看着没反应）；反过来也一样。
# 第二个参数（可选）指定冷却类别，默认 1 = 手势。
cool() {
    f="$LASTF"
    [ -n "$2" ] && [ "$2" = "reclaim" ] && f="$LASTF.reclaim"
    last=$(cat "$f" 2>/dev/null || echo 0)
    now=$(date +%s)
    if [ $((now - last)) -lt "$1" ]; then
        return 1
    fi
    echo "$now" > "$f"
    return 0
}

start_pet() {
    am start --display "$REAR" -n "$ACT" --activity-single-top >/dev/null 2>&1
}

# 主屏是不是亮着。
# 亮着就别在它上面闪宠物（把宠物搬到 0 号屏再搬回来时，它会在主屏上露一下）。
# 只取 dumpsys power 的头 4KB，head -c 提前关管道、dumpsys 被 SIGPIPE 打断，很便宜。
main_screen_awake() {
    dumpsys power 2>/dev/null | head -c 4000 | grep -q "mWakefulness=Awake"
}

# 把宠物顶到 1 号屏最前面。$1 = force（用户明确要）| auto（自动回收，怕闪就跳过）
#
# 为什么不用 am start：MIUI 在 ActivityStarterImpl 里把"第三方应用在背屏显示"这条
# 路堵死了，日志是
#     should not allow app = com.rearpet.pet show on rear display -> result code=102
# 连 com.android.settings、com.tencent.mm 都同样被拒 —— 所以不是白名单问题，
# 是"背屏只准 MIUI 自己的东西被启动"。唯一能过的是**搬任务**（move-stack 不走那个检查）。
raise_pet() {
    how=${1:-auto}
    set -- $(pet_task)
    tid=$1
    disp=$2
    if [ -z "$tid" ]; then
        place_pet soft
        return
    fi
    if [ "$disp" != "$REAR" ]; then
        am display move-stack "$tid" "$REAR" >/dev/null 2>&1
        log "raise: 任务在 $disp 号屏，搬回 $REAR"
        return
    fi

    # 任务已经在背屏。**如果它已经在前台，就什么都别做** ——
    # 下面那趟 move-stack 往返要闪约 0.1 秒，宠物明明已经在最前面的时候
    # 还去搬它，用户看到的就是"划一下闪一下"。
    case "$(rear_top)" in
        *"$PKG"*)
            log "raise: 宠物已经在背屏前台，不搬"
            return 0
            ;;
    esac
    # 任务已经在背屏、只是被官方桌面压在下面：同屏 move-stack 会被拒
    # （"to its current taskDisplayArea"），只能搬出去再搬回来 ——
    # 而这一下会让宠物在主屏上整屏出现约 0.1 秒（主屏灭着时，闪的是背屏本身）。
    #
    # 所以这里的分工是硬性的：
    #   auto  —— 自动回收，**永远不搬同屏任务**。宁可让宠物暂时被盖住，
    #            也绝不为了"自动"去闪用户的屏。
    #   force —— 用户双指上滑明确要求，才允许这一趟往返。
    if [ "$how" = "auto" ]; then
        log "raise: 宠物被官方压在下面，auto 不搬（搬会闪屏，等用户双指上滑）"
        return 1
    fi
    am display move-stack "$tid" 0 >/dev/null 2>&1
    am display move-stack "$tid" "$REAR" >/dev/null 2>&1
    log "raise: [force] 搬出去再搬回来，把宠物顶到最前"
}

# 宠物任务现在在哪个屏上：打印 "taskId displayId"（没有任务就什么都不打印）
pet_task() {
    am stack list 2>/dev/null |
        awk 'BEGIN { d = "" }
             /^RootTask id=/ { if (match($0, /displayId=[0-9]+/)) d = substr($0, RSTART + 10, RLENGTH - 10) }
             /com\.rearpet\.pet/ {
                 if (match($0, /taskId=[0-9]+/)) print substr($0, RSTART + 7, RLENGTH - 7), d
             }'
}

# 把宠物放到背屏上。
#
# $1 = hard | soft
#   hard —— 安装时用。force-stop 重建任务，能清掉重装 APK 后留在背屏的"空壳"。
#   soft —— 运行期用（App 的搬家请求、自动回收）。**绝不 force-stop**。
#
# 为什么必须区分：force-stop 会杀掉 App，App 重启后落在 0 号屏、又写一次搬家
# 请求，于是 request_loop 又 force-stop …… 实测每 2 秒一轮、任务号一路涨，
# 就是用户看到的「一直在切换、退出」。
#
# soft 模式下如果任务已经存在，只做 move-stack 把它搬过去；只有任务真的不存在
# 时才重建。
place_pet() {
    pmode=${1:-soft}
    set -- $(pet_task)
    tid=$1
    disp=$2

    if [ -n "$tid" ] && [ "$pmode" != "hard" ]; then
        if [ "$disp" = "$REAR" ]; then
            log "place[soft]: 任务 $tid 已经在背屏，不动它"
            return 0
        fi
        am display move-stack "$tid" "$REAR" >/dev/null 2>&1
        log "place[soft]: 任务 $tid 从 $disp 号屏搬到 $REAR（不重建、不杀 App）"
        return 0
    fi

    # 下面这条路径会杀掉 App，只在安装（--place）或任务确实不存在时走。
    am force-stop "$PKG" >/dev/null 2>&1
    sleep 0.3
    am start -n "$ACT" >/dev/null 2>&1
    sleep 0.8
    set -- $(pet_task)
    if [ -n "$1" ]; then
        am display move-stack "$1" "$REAR" >/dev/null 2>&1
        log "place[$pmode]: 先在 0 号屏建任务 $1，再 move-stack 到 $REAR"
    else
        log "place: 拉不起宠物任务，放弃"
    fi
}

pet_process_alive() {
    ps -A 2>/dev/null | grep -q "com.rearpet.pet"
}

# 让出背屏：官方桌面是 1 号屏的 home，普通 app 没法"启动"它盖在自己头上
# （am start 会回一句 brought to the front，画面不变）。所以改成通知 App 自己
# 退到后台 —— 退下去露出来的就是 home。见 MainActivity 里的 BACK 分支。
#
# token 必须带：接收器是导出的（shell 发不进 NOT_EXPORTED 的），App 用口令
# 区分"自己人"和"任意第三方 App"。口令文件由 App 启动时写在本 App 私有目录。
BCAST_TOKEN_F=/storage/emulated/0/Android/data/com.rearpet.pet/files/.bcast.token
bcast() {
    tok=$(cat "$BCAST_TOKEN_F" 2>/dev/null)
    if [ -n "$tok" ]; then
        am broadcast -a "$1" --es token "$tok" >/dev/null 2>&1
    else
        # 老版本 App 没写口令：退回不带 token（接收端会拒，但至少不崩）
        am broadcast -a "$1" >/dev/null 2>&1
    fi
}

show_official() {
    bcast com.rearpet.pet.BACK
}

# 1 号屏现在最上面那个任务。
# 注意：这里一定要保留 `head`。dumpsys 写满管道后会收到 SIGPIPE 提前退出，
# 不必把整个 Activity 栈 dump 完；否则每 15 秒一次的巡检就是一次全量 dump，
# 在低端机上功耗/卡顿都很明显。4000 行足够覆盖到 Display #1。
rear_top() {
    dumpsys activity activities 2>/dev/null | head -4000 |
        awk '/Display #1 /{f=1;next} f && /\* Task\{/{print;exit}'
}

# 官方桌面抢前台 -> 如果当前想看的宠物，就抢回来
reclaim() {
    if [ "$(getmode)" = "official" ]; then
        return
    fi
    if ! cool 2 reclaim; then
        return
    fi
    # 30 秒窗口内连续被抢 6 次以上，说明官方在反复抢，先退让一会儿，
    # 免得两边每秒互殴（既费电，背屏也一直在闪）。
    # 计数必须按时间窗衰减 —— 以前 verify_loop 每 15 秒把它清零，
    # 窗口被压到 ≤15 秒，这条退让逻辑实际上永远走不到。
    now_ts=$(date +%s)
    at=$(cat "$CNT_AT" 2>/dev/null || echo 0)
    if [ $((now_ts - at)) -gt 30 ]; then
        cnt=0
    else
        cnt=$(cat "$CNTF" 2>/dev/null || echo 0)
    fi
    cnt=$((cnt + 1))
    echo "$cnt" > "$CNTF"
    echo "$now_ts" > "$CNT_AT"
    if [ "$cnt" -gt 6 ]; then
        log "rec: 官方在反复抢前台（30 秒内 $cnt 次），退让 15 秒"
        echo 0 > "$CNTF"
        echo 0 > "$CNT_AT"
        sleep 15
    fi
    raise_pet auto
    log "rec: 官方抢了前台，试着把宠物拉回 1 号屏"
}

# ---------------- A. 手势 ----------------
gesture_loop() {
    while :; do
        dev=$(find_touch)
        if [ -z "$dev" ]; then
            log "gest: 找不到背屏触摸设备 $TOUCH_NAME，5 秒后重试"
            sleep 5
            continue
        fi
        log "gest: 开始监听 $dev ($TOUCH_NAME)"
        getevent -q -l "$dev" 2>>"$LOGF" | sh "$GEST" | while read -r g; do
            case "$g" in
                SWIPE_DOWN)
                    if cool 1; then
                        setmode official
                        show_official
                        log "gest: 双指下滑 -> 官方背屏"
                    fi
                    ;;
                SWIPE_UP)
                    if cool 1; then
                        setmode pet
                        raise_pet force
                        log "gest: 双指上滑 -> 宠物"
                    fi
                    ;;
            esac
        done
        log "gest: getevent 退出，2 秒后重连"
        sleep 2
    done
}

# ---------------- B. 回收 ----------------
# 只认「官方桌面拿到前台」和「宠物进程/页面没了」这两类事件，
# 背屏熄屏（宠物只是被暂停）不会踩进来，避免无谓地反复 am start。
reclaim_loop() {
    while :; do
        logcat -b events -T 1 \
            -s wm_on_top_resumed_gained_called:V \
               wm_on_resume_called:V \
               wm_finish_activity:V \
               wm_destroy_activity:V \
               am_proc_died:V 2>/dev/null |
        while read -r line; do
            case "$line" in
                # 只在官方桌面**真的回到前台**时才算被抢。原来这里只匹配包名，
                # 结果 wm_finish_activity / am_proc_died 之类也会命中，
                # 背屏上任何一点动静都会触发一次抢占尝试。
                *"$OFFICIAL_PKG"*)
                    case "$line" in
                        *wm_on_resume_called*|*wm_on_top_resumed_gained_called*)
                            reclaim
                            ;;
                    esac
                    ;;
                # 只认宠物本体（MainActivity）被结束/被杀；桌面图标那个
                # Launcher 也是本包的，它一点开就 finish，别把它也当成"宠物没了"。
                *"$PKG.MainActivity"*|*",$PKG,"*)
                    case "$line" in
                        *wm_finish_activity*|*wm_destroy_activity*|*am_proc_died*)
                            if [ "$(getmode)" = "pet" ]; then
                                log "rec: 宠物被销毁/被杀，重新拉起"
                                raise_pet auto
                            fi
                            ;;
                    esac
                    ;;
            esac
        done
        log "rec: logcat 退出，2 秒后重连"
        sleep 2
    done
}

# ---------------- C. 巡检 ----------------
# 兜底：事件漏了（比如守护进程刚起来就错过了）也能在 1 分钟内纠正
verify_loop() {
    sleep 25
    while :; do
        if [ "$(getmode)" = "pet" ]; then
            top=$(rear_top)
            case "$top" in
                *"$PKG"*) ;;
                *)
                    log "chk: 1 号屏前台不是宠物 -> $top"
                    raise_pet auto
                    ;;
            esac
        fi
        # 这里**不能**清零 $CNTF：它记的是"30 秒窗口内被官方抢了几次前台"，
        # 每 15 秒清零一次就把窗口压成 15 秒，reclaim 里的"退让 15 秒"永远走不到。
        rotate_log          # 常驻进程不能只在启动时轮转，否则几周就是几十 MB
        sleep 15
    done
}

# ---------------- D. App 的「搬家请求」 ----------------
# 用户点图标时，App 会开在 0 号屏（系统的默认屏），而它自己没法把自己挪到
# 1 号屏（App 只能"启动到某块屏"，启动目标屏睡着时会被拒 error 102）。
# 所以 App 会在这个文件里写一个时间戳，这里看到就把它搬过去。
request_loop() {
    lastreq=0
    while :; do
        if [ -f "$REQ" ]; then
            ts=$(cat "$REQ" 2>/dev/null)
            now=$(date +%s)
            # 闸门是必须的。App 在"自己认为还没到背屏"的时候会反复写这个文件，
            # 不设冷却就会变成每 2 秒搬一次的死循环（任务号一路涨）。
            #
            # 但顺序很重要：先判冷却、再删文件。以前是先 rm 再判，落在冷却窗里的
            # 那次请求被直接吞掉 —— 而 App/Launcher 都只写一次、不会重写，
            # 于是"点了图标没反应"。
            if [ $((now - lastreq)) -lt 3 ]; then
                log "req: 3 秒内重复请求，忽略（文件留着，下一轮重试）"
                sleep 1
                continue
            fi
            rm -f "$REQ" 2>/dev/null
            lastreq=$now
            log "req: App 请求上背屏 (ts=$ts)"
            setmode pet
            place_pet soft
            echo 0 > "$CNTF"
        fi
        sleep 1
    done
}

# ---------------- 启动 ----------------
# 自检模式：sh petd.sh --probe  （install.ps1 用它确认设备名/节点有没有对上）
if [ "$1" = "--probe" ]; then
    echo "touch=$(find_touch)  name=$TOUCH_NAME  pkg=$PKG  rear=$REAR"
    exit 0
fi

# 单次放宠模式：sh petd.sh --place （install.ps1 用它把宠物摆上背屏）
# 这里用 hard：重装 APK 后留在背屏的旧任务可能已经是空壳，必须重建一次。
if [ "$1" = "--place" ]; then
    place_pet hard
    echo "pet=$(pet_task)"
    exit 0
fi

# 单次顶到最前：sh petd.sh --raise （调试用，等价于双指上滑那一下）
if [ "$1" = "--raise" ]; then
    raise_pet force
    echo "pet=$(pet_task)  main_awake=$(main_screen_awake && echo yes || echo no)"
    exit 0
fi

# 清场：sh petd.sh --kill
#
# 只清掉**本脚本自己**留下的进程，绝不按名字扫全系统。
# 旧版本这里是 `ps -A | grep ' (getevent|logcat)$' | kill -9` —— 那是横扫，
# 用户自己开的 logcat、其他调试工具、别人的 getevent 会被一起杀掉。
# 现在改成：找 petd.sh 的进程 + 启动时登记的循环 pid，
# 再连同它们的直接子进程（那几个 getevent / sh / logcat）一起收掉。
#
# 注意 ps -A 默认不带命令行，必须显式要 ARGS，否则匹配不到脚本名
# （之前就是这样导致两个守护进程同时跑，日志里每条 rec 都出现两遍）。
if [ "$1" = "--kill" ]; then
    self=$$
    # 一次快照。**这一点很关键**：先杀父进程，它的子进程会被 reparent 到
    # init（PPID 变成 1），之后再按 PPID 找子进程就找不到了 —— 实测会漏掉
    # getevent / logcat / petgest 三个孤儿。所以必须先把整棵树算完。
    SNAP=$(ps -A -o PID,PPID,ARGS 2>/dev/null)
    roots=$(echo "$SNAP" | grep -E "petd\.sh|petwd\.sh" | grep -v -- "--kill" | awk '{print $1}')
    if [ -f "$KIDS" ]; then
        roots="$roots $(cat "$KIDS" 2>/dev/null)"
    fi
    # 广度优先展开整棵树（用上面那份快照，不重新 ps）
    tree=""
    front="$roots"
    while [ -n "$front" ]; do
        next=""
        for p in $front; do
            [ -z "$p" ] && continue
            case " $tree " in *" $p "*) continue ;; esac
            tree="$tree $p"
            next="$next $(echo "$SNAP" | awk -v pp="$p" '$2==pp{print $1}')"
        done
        front="$next"
    done
    # 逆序（叶 -> 根）杀。这样不会留下"父死了、自己变孤儿还活着"的进程。
    # 树外的进程（比如用户自己开的 logcat）根本不在 tree 里，不会被碰。
    kills=$(echo $tree | tr ' ' '\n' | awk 'NF{a[NR]=$0} END{for(i=NR;i>0;i--)print a[i]}')
    for p in $kills; do
        [ "$p" = "$self" ] && continue
        kill -9 "$p" 2>/dev/null
    done
    rm -f "$PIDF" "$KIDS"
    rm -rf "$LOCKD" 2>/dev/null
    # 记一个「用户主动停了」的标记，让 PC 端的 autorecover 别把它又拉起来。
    # install.ps1 部署完成后会删掉这个文件。
    echo "$(date +%s)" > "$PAUSEF" 2>/dev/null
    echo killed
    exit 0
fi

if [ -f "$PIDF" ]; then
    old=$(cat "$PIDF" 2>/dev/null)
    if [ -n "$old" ] && kill -0 "$old" 2>/dev/null; then
        echo "petd 已在运行 (pid=$old)"
        exit 0
    fi
fi

# 单实例闸门：上面「读 pid → 判断 → 写 pid」不是原子的，两个启动并发时
# 会同时通过（日志里每条 rec 出现两遍就是这么来的）。mkdir 是原子的，
# 用它当锁；持锁进程已死就把锁抢过来。（$LOCKD 在文件头就定义了）
for i in 1 2 3; do
    if mkdir "$LOCKD" 2>/dev/null; then
        echo $$ > "$LOCKD/pid"
        break
    fi
    holder=$(cat "$LOCKD/pid" 2>/dev/null)
    if [ -n "$holder" ] && kill -0 "$holder" 2>/dev/null; then
        echo "petd 已在运行 (lock pid=$holder)"
        exit 0
    fi
    rm -rf "$LOCKD" 2>/dev/null
done
echo $$ > "$PIDF"

# 日志超过 256KB 就重开
rotate_log() {
    [ -f "$LOGF" ] || return 0
    sz=$(wc -c < "$LOGF" 2>/dev/null || echo 0)
    if [ "$sz" -gt 262144 ]; then
        mv -f "$LOGF" "$LOGF.old" 2>/dev/null
    fi
}
rotate_log

# 起步默认「我要看宠物」。之后由手势切换。
setmode pet
echo 0 > "$CNTF"
log "=== petd 启动 pid=$$ 触摸设备=$(find_touch) ==="
log "启动时 1 号屏前台：$(rear_top)"

# 先把 4 个循环的 pid 记下来，--kill 时按这份名单精确清场，
# 不用去猜系统里哪些 getevent/logcat 是"我们的"。
: > "$KIDS"
gesture_loop &  echo $! >> "$KIDS"
reclaim_loop &  echo $! >> "$KIDS"
verify_loop &   echo $! >> "$KIDS"
request_loop &  echo $! >> "$KIDS"
wait
