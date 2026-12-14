"""为槐序面馆演示绘制原创矢量场景，生成可替换的无字竖屏素材。
依赖 Debian python3-cairo、python3-pil。运行脚本后只会生成对应的图片文件。
"""
from __future__ import annotations

import io
import math
import random
import sys
from pathlib import Path

import cairo
from PIL import Image, ImageChops


def rgb(value: str) -> tuple[float, float, float]:
    """将十六进制颜色转换为 Cairo 色值。"""
    return tuple(int(value[i:i + 2], 16) / 255 for i in (0, 2, 4))


def paint(ctx: cairo.Context, color: str, alpha: float = 1) -> None:
    """设置画笔颜色与透明度。"""
    ctx.set_source_rgba(*rgb(color), alpha)


def ellipse(ctx: cairo.Context, x: float, y: float, w: float, h: float) -> None:
    """将椭圆添加到当前路径。"""
    ctx.save()
    ctx.translate(x, y)
    ctx.scale(w, h)
    ctx.arc(0, 0, 1, 0, math.tau)
    ctx.restore()


def disc(ctx: cairo.Context, x: float, y: float, w: float, h: float, color: str) -> None:
    """填充一个椭圆。"""
    paint(ctx, color)
    ellipse(ctx, x, y, w, h)
    ctx.fill()


def poly(ctx: cairo.Context, points: list, color: str) -> None:
    """以纯色填充闭合多边形。"""
    ctx.move_to(*points[0])
    for point in points[1:]:
        ctx.line_to(*point)
    ctx.close_path()
    paint(ctx, color)
    ctx.fill()


def line(ctx: cairo.Context, points: list, color: str, width: float, alpha: float = 1) -> None:
    """用圆角线连接给出的点。"""
    paint(ctx, color, alpha)
    ctx.set_line_width(width)
    ctx.move_to(*points[0])
    for point in points[1:]:
        ctx.line_to(*point)
    ctx.stroke()


def gradient(ctx: cairo.Context, y1: float, y2: float, top: str, bottom: str) -> None:
    """设置当前路径的垂直双色渐变。"""
    pat = cairo.LinearGradient(0, y1, 0, y2)
    pat.add_color_stop_rgb(0, *rgb(top))
    pat.add_color_stop_rgb(1, *rgb(bottom))
    ctx.set_source(pat)


def egg(ctx: cairo.Context, x: float, y: float, rotation: float) -> None:
    """绘制半个溏心蛋。"""
    ctx.save()
    ctx.translate(x, y)
    ctx.rotate(rotation)
    disc(ctx, 1.3, 1.8, 17, 10.5, '9f592d')
    disc(ctx, 0, 0, 17, 10.5, 'fff1bf')
    disc(ctx, 1.4, 1, 9, 6.7, 'c35d22')
    disc(ctx, 2, -.3, 8, 5.9, 'f4a329')
    disc(ctx, 4.3, -1.4, 3, 1.4, 'ffd46b')
    ctx.restore()


def beef_cube(ctx: cairo.Context, x: float, y: float, size: float, rot: float) -> None:
    """绘制有炖煮肌理的红烧牛肉块。"""
    ctx.save()
    ctx.translate(x, y)
    ctx.scale(size, size)
    ctx.rotate(rot)
    poly(ctx, [(-12, 0), (-9, -6), (6, -9), (14, -3), (12, 5), (1, 9), (-10, 6)], '643228')
    poly(ctx, [(-12, -1), (-8, -7), (5, -9), (13, -4), (5, 1), (-4, 3)], '9b4a2c')
    poly(ctx, [(-7, -5), (3, -7), (9, -5), (1, -3)], 'be6d41')
    line(ctx, [(-7, 2), (-3, 0), (1, 1.2), (8, -2)], 'd09261', 1.05)
    line(ctx, [(1, 5), (5, 4), (8, 2)], 'ac6a4d', .7)
    ctx.restore()


def leaf(ctx: cairo.Context, x: float, y: float, length: float, height: float,
         angle: float, color: str) -> None:
    """绘制带叶脉的叶片。"""
    ctx.save()
    ctx.translate(x, y)
    ctx.rotate(angle)
    ctx.move_to(0, 0)
    ctx.curve_to(length * .33, -height, length * .8, -height * .6, length, -.7)
    ctx.curve_to(length * .72, height * .8, length * .3, height, 0, 0)
    paint(ctx, color)
    ctx.fill()
    line(ctx, [(1, 0), (length * .8, -.2)], 'b1b36a', max(.3, length / 58), .75)
    ctx.restore()


def bowl(ctx: cairo.Context, x: float, y: float, scale: float, kind: str) -> None:
    """绘制釉面面碗、汤底、面条与对应配料。"""
    rng = random.Random(223 if kind == 'beef' else 623)
    ctx.save()
    ctx.translate(x, y)
    ctx.scale(scale, scale)
    glaze = '477e83' if kind == 'beef' else '478785'
    # 碗足、釉面与手绘青花带。
    disc(ctx, 3, 48, 31, 7, '929485')
    disc(ctx, 0, 44, 31, 8, 'e6dcc1')
    ctx.move_to(-88, -4)
    ctx.curve_to(-85, 14, -69, 43, -32, 49)
    ctx.curve_to(-10, 54, 34, 53, 56, 37)
    ctx.curve_to(75, 23, 86, 5, 88, -4)
    ctx.close_path()
    gradient(ctx, -7, 50, 'ffefd0', 'b7beb0')
    ctx.fill()
    ctx.move_to(-85, 3)
    ctx.curve_to(-47, 31, 39, 34, 84, 4)
    ctx.curve_to(80, 13, 76, 17, 71, 22)
    ctx.curve_to(30, 42, -42, 37, -74, 20)
    ctx.close_path()
    paint(ctx, glaze)
    ctx.fill()
    for i in range(-7, 8):
        px = i * 9
        py = 26.5 - (px / 17)**2
        line(ctx, [(px - 2.2, py + 1), (px - .3, py - 1.3), (px + 2.6, py + 1.1)], 'd7e3c7', .9)
    disc(ctx, 0, -5, 89, 42.5, 'f7ebce')
    disc(ctx, 0, -6, 85, 39, glaze)
    disc(ctx, 0, -5.7, 82.8, 37.3, 'f9efd8')
    disc(ctx, 0, -4.3, 79.5, 34, '9a5b29' if kind == 'beef' else 'a47636')
    disc(ctx, 0, -3, 76.7, 31.5, 'b97632' if kind == 'beef' else 'c48f42')
    # 面条被截在汤面椭圆内，拐弯和遮挡来自固定种子。
    ctx.save()
    ellipse(ctx, 0, -3, 75.6, 30)
    ctx.clip()
    for i in range(67):
        cx = rng.uniform(-60, 60)
        cy = rng.uniform(-25, 25)
        turns = rng.uniform(1.0, 1.7)
        angle = rng.random() * math.tau
        radius = rng.uniform(7, 21)
        points = []
        for j in range(38):
            t = j / 37 * turns * math.tau
            rr = radius * (.56 + j / 52)
            points.append((cx + math.cos(t + angle) * rr + j / 6,
                           cy + math.sin(t + angle) * rr * .40 + math.sin(t * .65) * 2))
        line(ctx, points, rng.choice(['be7733', 'cf8d45']), 2.2)
        line(ctx, [(px, py - .55) for px, py in points], rng.choice(['f4c86c', 'f7d47f', 'e9b15b']), 1.15)
    ctx.restore()
    if kind == 'beef':
        for bx, by, sz, rot in [(-44,-1,.95,.08),(-29,-14,1.1,-.17),(-10,-6,.97,.25),(-33,6,.92,.23)]:
            beef_cube(ctx, bx, by, sz, rot)
        egg(ctx, 28, -14, -.40)
    else:
        for i in range(15):
            lx, ly = rng.uniform(-43, 41), rng.uniform(-18, 13)
            line(ctx, [(lx-6, ly+3),(lx+2,ly),(lx+10,ly-5),(lx+18,ly-7)], rng.choice(['405c36','58763b','ac8b3c']), rng.uniform(1.3,2.7))
    for i in range(33):
        px, py = rng.gauss(13 if kind == 'beef' else -16, 15), rng.gauss(6 if kind == 'beef' else -6, 7)
        if abs(px) < 59:
            ctx.save()
            ctx.translate(px, py)
            ctx.rotate(rng.uniform(-.7, .7))
            ellipse(ctx,0,0,rng.uniform(.9,2),rng.uniform(.6,1))
            paint(ctx, rng.choice(['325a3c','477744','8e9d4e','a3a05a']))
            ctx.set_line_width(1.0)
            ctx.stroke()
            ctx.restore()
    for i in range(19):
        px, py = rng.uniform(-54,56),rng.uniform(-17,15)
        disc(ctx,px,py,.8,.32,'f6cd8e')
    ctx.restore()


def chopsticks(ctx: cairo.Context, x: float, y: float, angle: float, length: float) -> None:
    """绘制一双尖端收细的木筷。"""
    ctx.save()
    ctx.translate(x, y)
    ctx.rotate(angle)
    for d in [0, 7.5]:
        poly(ctx, [(1, d + 4), (length, d + 3), (length, d + 6), (1, d + 5)], 'af8b68')
        poly(ctx, [(0, d), (length, d - 1.2), (length, d + 2.2), (0, d + 1.2)], '653e2c')
        line(ctx, [(length * .6, d), (length - 2, d - .4)], 'ad6940', .8)
    ctx.restore()


def window_scene(ctx: cairo.Context) -> None:
    """绘制日照窗景、街道绿植和临窗木桌。"""
    gradient(ctx, 0, 410, '9fcaca', 'f5e2b8')
    ctx.paint()
    disc(ctx, 262, 118, 37, 37, 'f8dda1')
    # 层叠的街区与远处屋顶。
    rng = random.Random(30)
    for level in [0, 1]:
        x = -15
        for i in range(10):
            w = rng.randint(26, 65)
            top = rng.randint(222, 280) + 15 * level
            poly(ctx, [(x,top),(x+w,top-3),(x+w,345),(x,345)], ['a1b6a6','83a59a'][level])
            poly(ctx, [(x-2,top),(x+w*.48,top-rng.randint(4,22)),(x+w+2,top-3)], ['8ca99c','658e86'][level])
            for j in range(2):
                poly(ctx,[(x+5+j*10,top+8),(x+9+j*10,top+8),(x+9+j*10,top+17),(x+5+j*10,top+17)],'b5c5ac')
            x += w - 1
    for px, py, radius in [(12,230,52),(48,228,35),(11,277,62),(336,248,57),(366,188,41)]:
        disc(ctx, px, py, radius, radius, '749780')
        for i in range(17):
            lx = px+rng.uniform(-radius*.7,radius*.7)
            ly = py+rng.uniform(-radius*.65,radius*.6)
            leaf(ctx,lx,ly,rng.uniform(6,14),2.7,rng.uniform(-1.1,1.0),'92ac84')
    for a,b,w in [((-4,18),(361,2),10),((88,-2),(88,341),8),((282,-8),(282,328),8),((-4,167),(362,145),7),((-2,334),(366,308),13)]:
        line(ctx,[a,b],'527872',w)
        line(ctx,[(a[0]+3,a[1]+2),(b[0]+3,b[1]+2)],'cdbf94',1.5)
    poly(ctx,[(-2,342),(360,318),(360,366),(-2,392)],'e6bf91')
    poly(ctx,[(-2,376),(360,351),(360,397),(-2,424)],'a67e60')
    poly(ctx,[(-2,386),(362,355),(362,522),(-2,639)],'e6b67a')
    poly(ctx,[(-2,637),(362,520),(362,641),(-2,641)],'8e4e37')
    for i in range(22):
        py = 399 + i * 11
        line(ctx,[(-10,py),(110,py-13),(246,py-37),(365,py-62)],'b28156',.55,.62)
    poly(ctx,[(-2,436),(187,366),(236,362),(-2,474)],'f0ce91')
    poly(ctx,[(90,609),(122,598),(361,486),(361,497)],'d2a06e')
    # 桌边陶盆与窗台植物。
    line(ctx,[(39,344),(39,302),(26,267)],'597752',2)
    line(ctx,[(39,331),(50,302),(57,287)],'597752',1.7)
    for lx,ly,ln,h,rad in [(38,316,21,6,-2.43),(41,323,22,7,-.9),(34,297,20,5,-2.55),(29,281,14,4,-1.45),(49,308,19,5,-.2),(53,297,16,5,-1.12)]:
        leaf(ctx,lx,ly,ln,h,rad,'4c7860')
    poly(ctx,[(23,331),(54,330),(51,351),(29,352)],'a46047')
    line(ctx,[(23,331),(54,330)],'ce8f68',4)
    disc(ctx,205,460,100,25,'b18a5d')
    bowl(ctx,194,426,1.0,'beef')
    chopsticks(ctx,111,510,-.19,165)


def dish_scene(ctx: cairo.Context, kind: str) -> None:
    """绘制两种菜品各自的桌面配色与构图。"""
    beef = kind == 'beef'
    gradient(ctx, 0, 640, 'dfaa77' if beef else '9bbdb2', 'edcc94' if beef else 'c6ceac')
    ctx.paint()
    # 左上侧布巾带有经纬纹理。
    stripes = '9d654a' if beef else '477c76'
    poly(ctx,[(-10,-4),(156,-4),(48,280),(-10,322)], 'd99c7d' if beef else '86aaa0')
    ctx.save()
    ctx.move_to(-10,-4);ctx.line_to(156,-4);ctx.line_to(48,280);ctx.line_to(-10,322);ctx.close_path();ctx.clip()
    for k in range(-190,340,11):
        line(ctx,[(k,-10),(k-113,350)],stripes,.9,.60)
        line(ctx,[(-10,k),(174,k+61)],stripes,.65,.51)
    ctx.restore()
    # 木桌斜光与隐约纹理。
    poly(ctx,[(113,0),(185,0),(361,94),(361,143)],'ead0a1' if beef else 'c0d2b9')
    for i in range(18):
        h=20+i*40
        line(ctx,[(-20,h),(60,h+1),(151,h+10),(278,h+12),(370,h+18)],'967551' if beef else '739688',.45,.35)
    # 青瓷佐料碟与筷架。
    disc(ctx,8,496,58,26,'bf966a' if beef else '809d87')
    disc(ctx,7,490,56,26,'f3e4bb')
    disc(ctx,7,489,50,21,'838d72')
    disc(ctx,7,490,45,18,'a45938' if beef else 'a5b17e')
    rng = random.Random(4)
    for i in range(40):
        dx,dy=rng.uniform(-40,40),rng.uniform(-16,16)
        if dx*dx/(41*41)+dy*dy/(16*16)<1:
            disc(ctx,7+dx,489+dy,2,1,'dfaa64' if beef else '78915e')
    disc(ctx,198,375,138,44,'c19667' if beef else '87a38b')
    bowl(ctx,182,319,1.87,kind)
    ctx.save()
    ctx.translate(276,435);ctx.rotate(-.63)
    poly(ctx,[(-13,-3),(12,-5),(14,3),(-10,7)],'4f746b')
    ctx.restore()
    chopsticks(ctx,92,472,-.19,247)
    # 一对细葱 / 花椒点缀收尾。
    for i in range(6):
        px,py=225+i*9,530+math.sin(i*1.8)*5
        if beef:
            disc(ctx,px,py,1.5+i%2,.9,'8b6543')
        else:
            leaf(ctx,px,py,9,2,i*.2-.6,'688d6b')


def render_scene(kind: str, destination: Path) -> None:
    """以超采样绘制场景，加上可复现的轻纸纹。"""
    surface = cairo.ImageSurface(cairo.FORMAT_RGB24, 1080, 1920)
    ctx = cairo.Context(surface)
    ctx.scale(3, 3)
    ctx.set_line_width(1)
    ctx.set_line_cap(cairo.LINE_CAP_ROUND)
    ctx.set_line_join(cairo.LINE_JOIN_ROUND)
    if kind == 'window':
        window_scene(ctx)
    else:
        dish_scene(ctx,kind)
    buffer = io.BytesIO()
    surface.write_to_png(buffer)
    buffer.seek(0)
    img = Image.open(buffer).convert('RGB').resize((720,1280),Image.Resampling.LANCZOS)
    rng = random.Random(344)
    noise = Image.frombytes('L',img.size,rng.randbytes(img.width*img.height)).point(lambda v: 247+v//32)
    img = ImageChops.multiply(img,noise.convert('RGB'))
    img.save(destination,format='WEBP',quality=90,method=6)


def main() -> None:
    """将三张源插画写入目标目录。"""
    out = Path(sys.argv[1])
    out.mkdir(parents=True,exist_ok=True)
    for kind in ('beef','scallion','window'):
        render_scene(kind, out / f'{kind}.webp')


if __name__ == '__main__':
    main()
