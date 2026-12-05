#!/system/bin/sh
# petgest.sh - 从 getevent 的事件流里认出「背屏双指上下滑」
#
# 用法：getevent -q -l /dev/input/event6 | sh petgest.sh
# 输出：每识别到一次手势打印一行  SWIPE_DOWN  或  SWIPE_UP
#       没有手势就什么都不打印（空闲时一直阻塞在 read 上，不耗电）
#
# 判定规则：
#   * 一次手势里至少有两根手指，其中至少两根朝同一方向纵向移动 ≥ 40px；
#   * 位移最大的那根手指，纵向位移 ≥ 60px，并且明显大于横向（>1.5 倍），
#     斜着划不算；
#   * 手指抬完才结算，所以一次滑动只输出一行。
#
# 为什么按「每根手指自己的起点」算，而不是每帧算所有手指的平均位置：
# 两根手指落地的时间总差几十毫秒，平均值会跟着手指数变化漂移，
# 明明只是上下滑，横向会被算出几十像素的假位移，导致手势识别失效。
# （这条是单测 case 6 抓出来的，别改回平均值。）
#
# 注意：这个脚本必须用 mksh 的数组（set -A）。不要改成 awk —— awk 写到管道
# 是块缓冲的，要攒满 4KB 才吐出去，守护进程会等不到手势。

set -A gty 0 0 0 0 0 0 0 0 0 0   # 每个 slot(手指) 当前 y
set -A gtx 0 0 0 0 0 0 0 0 0 0   # 每个 slot(手指) 当前 x
set -A gdn 0 0 0 0 0 0 0 0 0 0   # 每个 slot 是否按着
set -A sty 0 0 0 0 0 0 0 0 0 0   # 本次手势里这根手指落下的 y
set -A stx 0 0 0 0 0 0 0 0 0 0   # 本次手势里这根手指落下的 x
set -A sst 0 0 0 0 0 0 0 0 0 0   # 起点是否已记录

slot=0
active=0      # 当前手势进行中

MIN_ONE=6000  # 主位移门槛：60px（驱动上报单位 1/100 px，背屏高 596px）
MIN_TWO=4000  # 另一根手指至少也要移动 40px，才算「双指一起滑」

while IFS=' ' read -r a b c d; do
    # 两种输入格式都要能吃：
    #   不带前缀：EV_ABS ABS_MT_SLOT 00000000
    #   带前缀  ：/dev/input/event6: EV_ABS ABS_MT_SLOT 00000000
    # getevent 的 -q 在不同 Android 版本上去不去前缀并不统一，夹具里也只覆盖了
    # 前者；这里按"第一段是不是以冒号结尾"判断，两种都归一化成 t/n/v。
    if [ "${a%:}" != "$a" ]; then
        t=$b; n=$c; v=$d
    else
        t=$a; n=$b; v=$c
    fi
    case "$t" in
        EV_ABS)
            case "$n" in
                ABS_MT_SLOT)
                    slot=$((16#$v))
                    [ $slot -gt 9 ] && slot=0
                    ;;
                ABS_MT_TRACKING_ID)
                    # 0xffffffff = 这根手指抬起来了
                    if [ "$v" = "ffffffff" ]; then
                        gdn[$slot]=0
                    else
                        gdn[$slot]=1
                    fi
                    ;;
                ABS_MT_POSITION_X)
                    gtx[$slot]=$((16#$v))
                    ;;
                ABS_MT_POSITION_Y)
                    gty[$slot]=$((16#$v))
                    ;;
            esac
            ;;
        EV_SYN)
            # 一帧报点结束：先补记这一帧里新落下的手指的起点
            cnt=0
            i=0
            while [ $i -lt 10 ]; do
                if [ ${gdn[$i]} -eq 1 ]; then
                    cnt=$((cnt + 1))
                    if [ ${sst[$i]} -eq 0 ]; then
                        sty[$i]=${gty[$i]}
                        stx[$i]=${gtx[$i]}
                        sst[$i]=1
                    fi
                fi
                i=$((i + 1))
            done

            if [ $cnt -gt 0 ]; then
                active=1
            elif [ $active -eq 1 ]; then
                # 手全抬起来了 -> 结算这次手势
                active=0
                best=0
                bestdy=0
                bestadx=0
                i=0
                while [ $i -lt 10 ]; do
                    if [ ${sst[$i]} -eq 1 ]; then
                        dy=$((gty[$i] - sty[$i]))
                        dx=$((gtx[$i] - stx[$i]))
                        ady=${dy#-}
                        adx=${dx#-}
                        if [ $ady -gt $best ]; then
                            best=$ady
                            bestdy=$dy
                            bestadx=$adx
                        fi
                    fi
                    i=$((i + 1))
                done

                if [ $best -ge $MIN_ONE ] && [ $best -gt $((bestadx * 3 / 2)) ]; then
                    if [ $bestdy -gt 0 ]; then dir=1; else dir=-1; fi
                    moved=0
                    i=0
                    while [ $i -lt 10 ]; do
                        if [ ${sst[$i]} -eq 1 ]; then
                            dy=$((gty[$i] - sty[$i]))
                            if [ $dir -gt 0 ]; then
                                [ $dy -ge $MIN_TWO ] && moved=$((moved + 1))
                            else
                                [ $dy -le -$MIN_TWO ] && moved=$((moved + 1))
                            fi
                        fi
                        i=$((i + 1))
                    done
                    if [ $moved -ge 2 ]; then
                        if [ $dir -gt 0 ]; then
                            echo SWIPE_DOWN
                        else
                            echo SWIPE_UP
                        fi
                    fi
                fi

                i=0
                while [ $i -lt 10 ]; do
                    sst[$i]=0
                    i=$((i + 1))
                done
            fi
            ;;
    esac
done
