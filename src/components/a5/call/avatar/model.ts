/**
 * 小禾三维模型。用几何体、曲线和材质表现柔和的面部、围巾和嫩芽，按帧更新姿态。
 */
import type { Object3D, Material } from "three";
import type { Painter, Pose } from "./frame";
import {
  Scene,
  Group,
  Vector3,
  Mesh,
  Color,
  BufferGeometry,
  Float32BufferAttribute,
  DoubleSide,
  OrthographicCamera,
  WebGLRenderer,
  ShaderMaterial,
  SphereGeometry,
  TubeGeometry,
  CatmullRomCurve3,
} from "three";

/** 只在浏览器支持 WebGL2 时创建三维画师。 */
export function makeModel(canvas: HTMLCanvasElement, context: WebGL2RenderingContext): Painter {
  const renderer = new WebGLRenderer({ alpha: true, antialias: true, canvas, context });
  const scene = new Scene(),
    cam = new OrthographicCamera(-1.74, 1.74, 1.74, -1.74, 0.1, 30);
  cam.position.z = 7;
  /** 挂载围绕局部原点旋转的关节。 */
  function group(parent: Object3D, x = 0, y = 0, z = 0): Group {
    const n = new Group();
    n.position.set(x, y, z);
    parent.add(n);
    return n;
  }
  const root = group(scene),
    bun = group(root, 0, -0.08, 0);

  /** 按法线混合暗部、亮部及轮廓光，面部材质单独绘制腮红。 */
  function glaze(name: string, dark: string, middle: string, light: string, rim: string, spec = 0.16, shine = 24): ShaderMaterial {
    /** 转换为自定义着色器使用的颜色空间。 */
    const c = (hex: string): Color => new Color(hex).convertLinearToSRGB();
    const m = new ShaderMaterial({
      uniforms: {
        d: { value: c(dark) },
        m: { value: c(middle) },
        l: { value: c(light) },
        r: { value: c(rim) },
        shine: { value: shine },
        spec: { value: spec },
      },
      side: DoubleSide,
      vertexShader:
        "varying vec3 n; varying vec3 pos; void main(){ n=normalMatrix*normal; pos=position; gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.0); }",
      fragmentShader: `varying vec3 n; varying vec3 pos;uniform vec3 d,m,l,r;uniform float spec,shine;
        void main(){vec3 N=normalize(n);if(!gl_FrontFacing) N=-N;
        vec3 key=normalize(vec3(-.45,.73,.54));
        float H=dot(N,key);float edge=pow(max(0.,1.-N.z),2.);
        vec3 C=mix(d,m,smoothstep(-.86,.30,H)); C=mix(C,l,smoothstep(.02,.98,H));
        C=mix(C,r,edge*.74);C+=spec*pow(max(0.,dot(N,normalize(vec3(-.40,.51,.84)))),shine);
        C+=vec3(.075,.048,.028)*pow(max(0.,dot(N,normalize(vec3(.85,.5,-.14)))),3.);
        ${
          name === "bao"
            ? `
        float face=smoothstep(.45,.8,pos.z);
        float blush=length(vec2((abs(pos.x)-.556)*4.9,(pos.y+.138)*8.4));
        C=mix(C,vec3(1.,.52,.50),face*.73*exp(-1.5*blush*blush));
        C*=1.-.13*smoothstep(.55,.88,-pos.y);
        C-=vec3(.065,.088,.13)*exp(-32.*pow(abs(abs(pos.x)-.35),2.)-50.*pow(abs(pos.y-.012),2.))*face;
        C-=vec3(.024,.078,.12)*exp(-18.*pos.x*pos.x-95.*pow(abs(pos.y-.963),2.));`
            : ""
        }
        gl_FragColor=vec4(C,1.);}`,
    });
    return m;
  }
  const body = glaze(
      "bao",
      "#d4c5cf",
      "#fff6e8",
      "#fffefa",
      "#f8f0ff",
      0.026,
      18,
    ),
    ivory = glaze("milk", "#c6afbc", "#fff2de", "#fffdfa", "#f4f1ff", 0.05),
    feet = glaze("boot", "#a3848b", "#f6bf92", "#ffdfb3", "#ffc190", 0.09),
    forest = glaze(
      "fern",
      "#036765",
      "#16af85",
      "#68ebb0",
      "#d4ffcb",
      0.06,
      20,
    ),
    spring = glaze("spring", "#086f60", "#5ac97b", "#bbf795", "#e1ffc9", 0.1),
    indigo = glaze(
      "apron",
      "#162b99",
      "#355fe8",
      "#678aff",
      "#779aef",
      0.09,
      20,
    ),
    sky = glaze("silk", "#2435ac", "#487bfd", "#92b9ff", "#99c9ff", 0.08, 23),
    gold = glaze("pin", "#bf5c1b", "#ffac3a", "#ffec86", "#ffe097", 0.28, 33),
    eye = glaze("eyes", "#2e2040", "#271c35", "#503749", "#392835", 0.11, 40),
    pupil = glaze("star", "#f4f5ff", "#fff", "#fff", "#fff", 0.04),
    mouth = glaze("lip", "#502938", "#351928", "#502532", "#442034", 0.03),
    tongue = glaze("tongue", "#d24b57", "#ff7477", "#ffa18e", "#ff848b", 0.04),
    peach = glaze("blush", "#ff967b", "#ffb4a2", "#ffddc1", "#ffa897", 0.02);
  const unit = new SphereGeometry(1, 36, 22);
  /** 把几何体和材质组合成可定位的角色部件。 */
  function obj(g: Object3D, geo: BufferGeometry, mat: Material, x = 0, y = 0, z = 0): Mesh {
    const o = new Mesh(geo, mat);
    o.position.set(x, y, z);
    g.add(o);
    return o;
  }
  /** 多个部件共享球体网格，分别应用非等比缩放。 */
  function egg(g: Object3D, mat: Material, x: number, y: number, z: number, w: number, h: number, t: number): Mesh {
    const m = obj(g, unit, mat, x, y, z);
    m.scale.set(w, h, t);
    return m;
  }
  /** 用平滑曲线管道表现笑眼、嘴角及叶脉。 */
  function line(g: Object3D, mat: Material, coords: [number, number, number][], r = 0.016): Mesh {
    return obj(
      g,
      new TubeGeometry(
        new CatmullRomCurve3(coords.map((v) => new Vector3(...v))),
        22,
        r,
        10,
        false,
      ),
      mat,
    );
  }
  const headGeo = new SphereGeometry(1, 80, 60),
    p = headGeo.attributes.position;
  for (let i = 0; i < p.count; i++) {
    const x = p.getX(i),
      y = p.getY(i),
      z = p.getZ(i);
    const s = (1 - y * 0.13) * (1 + 0.117 * y * y);
    p.setXYZ(i, x * s, y * (1 + 0.105 * (1 - y * y)), z * s);
  }
  headGeo.computeVertexNormals();
  const face = obj(bun, headGeo, body);
  face.scale.set(1.05, 0.929, 0.935);
  const eyes: Group[] = [],
    arms: Group[] = [],
    boots: Mesh[] = [];
  for (const s of [-1, 1]) {
    const a = group(bun, s * 0.381, 0.047, 0.877);
    a.rotation.y = s * 0.288;
    egg(a, eye, 0, 0, 0, 0.092, 0.125, 0.047);
    egg(a, pupil, -0.027, 0.049, 0.042, 0.026, 0.029, 0.012);
    egg(a, pupil, 0.029, -0.046, 0.043, 0.01, 0.01, 0.005);
    eyes.push(a);
    const arm = group(bun, s * 0.885, -0.388, 0.1);
    egg(arm, ivory, s * 0.171, 0, 0, 0.262, 0.151, 0.188);
    arms.push(arm);
    boots.push(egg(bun, feet, s * 0.375, -0.867, 0.026, 0.19, 0.155, 0.251));
    for (let j = 0; j < 2; j++) {
      const xx = 0.543 + j * 0.054,
        yy = -0.113 - j * 0.009;
      const m = egg(
        bun,
        peach,
        xx * s,
        yy,
        0.942 * Math.sqrt(1 - Math.pow(xx / 1.067, 2) - 0.021),
        0.012,
        0.029,
        0.011,
      );
      m.rotation.z = -0.36;
    }
  }
  const lips = group(bun, 0, -0.1, 0.951);
  const smile = line(
    lips,
    mouth,
    [
      [-0.099, 0.018, -0.004],
      [-0.077, -0.015, -0.001],
      [0, -0.042, 0],
      [0.077, -0.015, -0.001],
      [0.099, 0.018, -0.004],
    ],
    0.019,
  );
  for (const s of [-1, 1])
    egg(smile, mouth, s * 0.099, 0.018, -0.004, 0.019, 0.019, 0.019);
  const open = group(lips);
  egg(open, mouth, 0, -0.064, 0, 0.098, 0.095, 0.026);
  egg(open, tongue, 0, -0.108, 0.009, 0.072, 0.043, 0.023);
  /** 构建贴合身体弧线的双层蓝围巾。 */
  function scarf(): void {
    const geo = new BufferGeometry(),
      pos = [],
      idx = [],
      cols = 65,
      rows = 17;
    for (let i = 0; i < cols; i++) {
      const t = (i / (cols - 1)) * Math.PI * 2;
      for (let j = 0; j < rows; j++) {
        const v = (j / (rows - 1)) * Math.PI * 2,
          width = 0.883 + Math.cos(v) * 0.059 - 0.104 * Math.sin(v);
        pos.push(
          Math.sin(t) * width,
          -0.617 -
            0.112 * Math.sin(v) +
            0.052 * Math.sin(t - 0.5) -
            0.05 * Math.cos(t),
          0.925 * width * Math.cos(t),
        );
        if (i && j) {
          const a = i * rows + j;
          idx.push(a - rows - 1, a - rows, a, a - rows - 1, a, a - 1);
        }
      }
    }
    geo.setAttribute("position", new Float32BufferAttribute(pos, 3));
    geo.setIndex(idx);
    geo.computeVertexNormals();
    obj(bun, geo, indigo);
  }
  scarf();
  const knot = group(bun, 0.43, -0.65, 0.711);
  egg(knot, sky, 0.175, -0.075, 0.004, 0.193, 0.084, 0.066).rotation.z = -0.42;
  egg(knot, indigo, 0.07, -0.147, 0.042, 0.081, 0.165, 0.054).rotation.z = 0.37;
  egg(knot, sky, 0, 0, 0.042, 0.135, 0.113, 0.105);
  egg(knot, gold, 0, 0, 0.13, 0.077, 0.076, 0.036);
  const sprout = group(bun, 0, 0.9, 0);
  line(
    sprout,
    forest,
    [
      [0, -0.027, 0],
      [0.014, 0.113, 0],
      [0.053, 0.179, 0],
    ],
    0.034,
  );
  /** 将球体沿叶片基部弯曲并细化叶尖。 */
  function leaf(s: number, x: number, y: number, size: number, rot: number, mat: Material): Group {
    const a = group(sprout, x, y, 0.006);
    a.scale.set(s * size, size, size);
    const geo = new SphereGeometry(1, 44, 30),
      pos = geo.attributes.position;
    for (let i = 0; i < pos.count; i++) {
      const u = (pos.getX(i) + 1) * 0.5,
        v = pos.getY(i),
        z = pos.getZ(i);
      const rad = 0.609 * u;
      pos.setXYZ(
        i,
        rad,
        0.163 * v * (1.22 - u * 0.36) + 0.2 * Math.sin(u * 2.45) + 0.09 * u,
        0.085 * z + 0.034 * v * v + 0.02 * u,
      );
    }
    geo.computeVertexNormals();
    obj(a, geo, mat);
    line(
      a,
      s < 0 ? forest : spring,
      [
        [0.025, 0.024, 0.035],
        [0.1, 0.1, 0.073],
        [0.24, 0.206, 0.088],
        [0.39, 0.261, 0.086],
      ],
      0.009,
    );
    a.rotation.z = rot;
    return a;
  }
  const l1 = leaf(-1, 0, 0.087, 0.87, 0.045, forest),
    l2 = leaf(1, 0.014, 0.108, 1.08, 0.055, spring);
  /** 微笑时切换为弧形眼睑。 */
  const joyful = eyes.map((socket) => {
    const arc = line(
      socket,
      eye,
      [
        [-0.087, -0.021, 0.02],
        [-0.045, 0.019, 0.03],
        [0, 0.033, 0.034],
        [0.045, 0.019, 0.03],
        [0.087, -0.021, 0.02],
      ],
      0.016,
    );
    for (const s of [-1, 1])
      egg(arc, eye, s * 0.087, -0.021, 0.02, 0.016, 0.016, 0.016);
    return arc;
  });
  arms[0].rotation.y = 0.4;
  arms[1].rotation.y = -0.4;
  return {
    kind: "3d",
    /** 三维画布与二维画布使用相同的物理像素大小。 */
    resize: (n: number): void => renderer.setSize(n, n, false),
    /** 更新角色关节并绘制一帧。 */
    paint(frame: Pose): void {
      const {
        t,
        m,
        turn,
        tilt,
        roll,
        bob,
        stretch,
        aperture,
        eyelid,
        grin,
        left,
        right,
        foliage,
        leafLeft,
        leafRight,
      } = frame;
      root.position.y = -0.105 + bob;
      root.rotation.y = turn;
      root.rotation.x = tilt;
      bun.rotation.z = roll;
      bun.scale.set(1 - (stretch - 1) * 0.38, stretch, 1);
      for (let i = 0; i < 2; i++) {
        const socket = eyes[i];
        socket.scale.y = grin ? 1 : eyelid;
        for (const part of socket.children)
          part.visible = grin ? part === joyful[i] : part !== joyful[i];
      }
      open.visible = aperture > 0.045;
      smile.visible = !open.visible;
      open.scale.set(1.08 - 0.27 * aperture, 0.27 + aperture * 0.88, 1);
      sprout.rotation.z = foliage;
      l1.rotation.z = leafLeft;
      l2.rotation.z = leafRight;
      arms[0].rotation.z = left;
      arms[1].rotation.z = right;
      arms[1].position.x = 0.885 + frame.reach;
      arms[1].position.y = -0.388 + frame.reach * 0.65;
      boots[0].rotation.z = -0.31 + 0.1 * m * Math.sin(t * 2.28);
      boots[1].rotation.z = 0.3 - 0.12 * m * Math.sin(t * 2.28 + 0.5);
      renderer.render(scene, cam);
    },
    /** 按引用去重后释放材质和网格，避免切换模式后残留显存。 */
    dispose(): void {
      const resources = new Set<BufferGeometry | Material>();
      scene.traverse((node) => {
        if (node instanceof Mesh) {
          resources.add(node.geometry);
          resources.add(node.material);
        }
      });
      for (const resource of resources) resource.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
    },
  };
}
