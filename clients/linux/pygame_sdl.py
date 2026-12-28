"""The part of pygame that rommancer-ui.py uses, over the system's SDL2, for consoles with Python and SDL2 but no pygame
(BananaOS). Run as: python3 pygame_sdl.py rommancer-ui.py [arguments]
"""
import ctypes as C
import glob
import runpy
import sys
import time
from functools import lru_cache
from types import SimpleNamespace as NS

sdl = C.CDLL("libSDL2-2.0.so.0")
ttf = C.CDLL("libSDL2_ttf-2.0.so.0")
img = C.CDLL("libSDL2_image-2.0.so.0")

FULLSCREEN = 0x1001
QUIT, KEYDOWN, TEXTINPUT = 0x100, 0x300, 0x303
JOYAXISMOTION, JOYHATMOTION, JOYBUTTONDOWN, JOYBUTTONUP = 0x600, 0x602, 0x603, 0x604
K_RETURN, K_BACKSPACE, K_ESCAPE, K_TAB, K_SPACE = 13, 8, 27, 9, 32
K_F1, K_RIGHT, K_LEFT, K_DOWN, K_UP, K_PAGEUP, K_PAGEDOWN = (0x40000000 | k for k in (0x3A, 0x4F, 0x50, 0x51, 0x52, 0x4B, 0x4E))

XRGB, ARGB = 0x16161804, 0x16362004

# The RG DS and RG DS Plus pad: its buttons in the order rommancer-ui.py takes for a pad without EmulationStation's
# mapping (A, B, X, Y, L, R, Select, Start), and its d-pad, four buttons, as a hat
PAD_NAME = "retrogame_joypad"
PAD_BUTTONS = {1: 0, 0: 1, 2: 2, 3: 3, 4: 4, 5: 5, 8: 6, 9: 7}
PAD_HAT = {13: (0, 1), 14: (0, -1), 15: (-1, 0), 16: (1, 0)}


class error(RuntimeError):
    pass


class _Surface(C.Structure):
    _fields_ = [("flags", C.c_uint32), ("format", C.c_void_p), ("w", C.c_int), ("h", C.c_int), ("pitch", C.c_int), ("pixels", C.c_void_p)]


class _Rect(C.Structure):
    _fields_ = [("x", C.c_int), ("y", C.c_int), ("w", C.c_int), ("h", C.c_int)]


class _Color(C.Structure):
    _fields_ = [("r", C.c_uint8), ("g", C.c_uint8), ("b", C.c_uint8), ("a", C.c_uint8)]


_SurfaceP = C.POINTER(_Surface)


def _fn(lib, name, res, *args):
    f = getattr(lib, name)
    f.restype, f.argtypes = res, args
    return f


_P, _I, _U, _S = C.c_void_p, C.c_int, C.c_uint32, C.c_char_p
_init = _fn(sdl, "SDL_InitSubSystem", _I, _U)
_error = _fn(sdl, "SDL_GetError", _S)
_window = _fn(sdl, "SDL_CreateWindow", _P, _S, _I, _I, _I, _I, _U)
_window_size = _fn(sdl, "SDL_GetWindowSize", None, _P, C.POINTER(_I), C.POINTER(_I))
_renderer = _fn(sdl, "SDL_CreateRenderer", _P, _P, _I, _U)
_texture = _fn(sdl, "SDL_CreateTexture", _P, _P, _U, _I, _I, _I)
_texture_update = _fn(sdl, "SDL_UpdateTexture", _I, _P, _P, _P, _I)
_render_copy = _fn(sdl, "SDL_RenderCopy", _I, _P, _P, _P, _P)
_present = _fn(sdl, "SDL_RenderPresent", None, _P)
_new_surface = _fn(sdl, "SDL_CreateRGBSurfaceWithFormat", _SurfaceP, _U, _I, _I, _I, _U)
_surface_from = _fn(sdl, "SDL_CreateRGBSurfaceWithFormatFrom", _SurfaceP, _P, _I, _I, _I, _I, _U)
_convert = _fn(sdl, "SDL_ConvertSurfaceFormat", _SurfaceP, _SurfaceP, _U, _U)
_free_surface = _fn(sdl, "SDL_FreeSurface", None, _SurfaceP)
_blit = _fn(sdl, "SDL_UpperBlit", _I, _SurfaceP, _P, _SurfaceP, C.POINTER(_Rect))
_stretch = _fn(sdl, "SDL_SoftStretchLinear", _I, _SurfaceP, _P, _SurfaceP, _P)
_fill = _fn(sdl, "SDL_FillRect", _I, _SurfaceP, C.POINTER(_Rect), _U)
_fill_rects = _fn(sdl, "SDL_FillRects", _I, _SurfaceP, C.POINTER(_Rect), _I, _U)
_poll = _fn(sdl, "SDL_PollEvent", _I, _P)
_pump = _fn(sdl, "SDL_PumpEvents", None)
_ticks = _fn(sdl, "SDL_GetTicks", _U)
_cursor = _fn(sdl, "SDL_ShowCursor", _I, _I)
_text_input = _fn(sdl, "SDL_StartTextInput", None)
_joy_count = _fn(sdl, "SDL_NumJoysticks", _I)
_joy_open = _fn(sdl, "SDL_JoystickOpen", _P, _I)
_joy_name = _fn(sdl, "SDL_JoystickName", _S, _P)
_joy_id = _fn(sdl, "SDL_JoystickInstanceID", _I, _P)
_quit = _fn(sdl, "SDL_Quit", None)
_ttf_init = _fn(ttf, "TTF_Init", _I)
_ttf_open = _fn(ttf, "TTF_OpenFont", _P, _S, _I)
_ttf_size = _fn(ttf, "TTF_SizeUTF8", _I, _P, _S, C.POINTER(_I), C.POINTER(_I))
_ttf_render = _fn(ttf, "TTF_RenderUTF8_Blended", _SurfaceP, _P, _S, _Color)
_ttf_height = _fn(ttf, "TTF_FontHeight", _I, _P)
_ttf_skip = _fn(ttf, "TTF_FontLineSkip", _I, _P)
_img_load = _fn(img, "IMG_Load", _SurfaceP, _S)
_img_save = _fn(img, "IMG_SavePNG", _I, _SurfaceP, _S)


def _check(ok):
    if not ok:
        raise error((_error() or b"").decode("utf-8", "replace") or "SDL error")
    return ok


class Rect:
    def __init__(self, x, y, w, h):
        self.x, self.y, self.w, self.h = int(x), int(y), int(w), int(h)

    left = property(lambda s: s.x, lambda s, v: setattr(s, "x", int(v)))
    top = property(lambda s: s.y, lambda s, v: setattr(s, "y", int(v)))
    width = property(lambda s: s.w, lambda s, v: setattr(s, "w", int(v)))
    height = property(lambda s: s.h, lambda s, v: setattr(s, "h", int(v)))
    right = property(lambda s: s.x + s.w, lambda s, v: setattr(s, "x", int(v) - s.w))
    bottom = property(lambda s: s.y + s.h, lambda s, v: setattr(s, "y", int(v) - s.h))
    centerx = property(lambda s: s.x + s.w // 2, lambda s, v: setattr(s, "x", int(v) - s.w // 2))
    centery = property(lambda s: s.y + s.h // 2, lambda s, v: setattr(s, "y", int(v) - s.h // 2))

    def _pair(a, b):  # noqa: N805
        def put(s, v):
            setattr(s, a, v[0])
            setattr(s, b, v[1])
        return property(lambda s: (getattr(s, a), getattr(s, b)), put)

    topleft, midtop, center, size = _pair("x", "y"), _pair("centerx", "y"), _pair("centerx", "centery"), _pair("w", "h")

    def __iter__(self):
        return iter((self.x, self.y, self.w, self.h))

    def copy(self):
        return Rect(*self)

    def inflate(self, dw, dh):
        return Rect(self.x - dw // 2, self.y - dh // 2, self.w + dw, self.h + dh)


class Surface:
    def __init__(self, ptr, parent=None):
        # PARENT: the surface whose pixels this one shows, kept alive with it
        self.ptr, self.parent = _check(ptr), parent

    def __del__(self):
        if getattr(self, "ptr", None) and _free_surface:
            _free_surface(self.ptr)

    def get_size(self):
        return self.ptr.contents.w, self.ptr.contents.h

    def get_width(self):
        return self.ptr.contents.w

    def get_height(self):
        return self.ptr.contents.h

    def get_rect(self, **at):
        r = Rect(0, 0, *self.get_size())
        for k, v in at.items():
            setattr(r, k, v)
        return r

    def fill(self, color):
        _fill(self.ptr, None, _rgb(color))

    def blit(self, src, at):
        x, y = tuple(at)[:2]
        _blit(src.ptr, None, self.ptr, _Rect(int(x), int(y), 0, 0))

    def convert_alpha(self):
        return Surface(_convert(self.ptr, ARGB, 0))

    def subsurface(self, area):
        x, y, w, h = area
        s = self.ptr.contents
        return Surface(_surface_from(s.pixels + y * s.pitch + x * 4, w, h, 32, s.pitch, ARGB), self)


# ---------- drawing: everything is made of horizontal runs ----------

def _rgb(c):
    return 0xFF000000 | int(c[0]) << 16 | int(c[1]) << 8 | int(c[2])


def _runs(surf, color, rects):
    rects = [r for r in rects if r[2] > 0 and r[3] > 0]
    if rects:
        _fill_rects(surf.ptr, (_Rect * len(rects))(*rects), len(rects), _rgb(color))


@lru_cache(maxsize=None)
def _corner(radius):
    """How far each row of a rounded corner starts from the edge, top row first"""
    return [radius - int((radius ** 2 - (radius - i - 0.5) ** 2) ** 0.5 + 0.5) for i in range(radius)]


def _insets(w, h, radius):
    c = _corner(max(0, min(radius, w // 2, h // 2)))
    return c + [0] * (h - 2 * len(c)) + c[::-1]


def _draw_rect(surf, color, rect, width=0, border_radius=0):
    x, y, w, h = (int(v) for v in rect)
    if w <= 0 or h <= 0:
        return
    if not width and border_radius <= 0:
        return _runs(surf, color, [(x, y, w, h)])
    outer = _insets(w, h, border_radius)
    if not width or 2 * width >= min(w, h):
        return _runs(surf, color, [(x + d, y + i, w - 2 * d, 1) for i, d in enumerate(outer)])
    inner = _insets(w - 2 * width, h - 2 * width, border_radius - width)
    runs = []
    for i, d in enumerate(outer):
        if i < width or i >= h - width:
            runs.append((x + d, y + i, w - 2 * d, 1))
        else:
            side = width + inner[i - width] - d
            runs += [(x + d, y + i, side, 1), (x + w - d - side, y + i, side, 1)]
    _runs(surf, color, runs)


def _draw_circle(surf, color, center, radius, width=0):
    r = int(radius)
    _draw_rect(surf, color, (int(center[0]) - r, int(center[1]) - r, 2 * r, 2 * r), width, r)


def _draw_polygon(surf, color, points):
    runs = []
    edges = list(zip(points, points[1:] + points[:1]))
    for y in range(int(min(p[1] for p in points)), int(max(p[1] for p in points)) + 1):
        xs = sorted(x1 + (y - y1) * (x2 - x1) / (y2 - y1) for (x1, y1), (x2, y2) in edges if y1 != y2 and min(y1, y2) <= y <= max(y1, y2))
        if xs:
            runs.append((int(xs[0]), y, int(xs[-1]) - int(xs[0]) + 1, 1))
    _runs(surf, color, runs)


def _draw_line(surf, color, a, b, width=1):
    dx, dy = b[0] - a[0], b[1] - a[1]
    n = max(1, int(max(abs(dx), abs(dy))))
    tall = abs(dx) >= abs(dy)
    size = (1, width) if tall else (width, 1)
    off = (0, -(width // 2)) if tall else (-(width // 2), 0)
    _runs(surf, color, [(int(a[0] + dx * i / n) + off[0], int(a[1] + dy * i / n) + off[1], *size) for i in range(n + 1)])


def _draw_lines(surf, color, closed, points, width=1):
    for a, b in zip(points, points[1:] + (points[:1] if closed else [])):
        _draw_line(surf, color, a, b, width)


draw = NS(rect=_draw_rect, circle=_draw_circle, polygon=_draw_polygon, line=_draw_line, lines=_draw_lines)


# ---------- screen ----------

_screen = NS(surf=None, renderer=None, texture=None)


def _set_mode(size, flags=0):
    # Centred on the first display (the top panel)
    win = _check(_window(b"Rommancer Sync", 0x2FFF0000, 0x2FFF0000, size[0] or 640, size[1] or 480, flags))
    w, h = _I(), _I()
    _window_size(win, C.byref(w), C.byref(h))
    # Accelerated and in step with the panel, else in software
    _screen.renderer = _check(_renderer(win, -1, 6) or _renderer(win, -1, 1))
    _screen.texture = _check(_texture(_screen.renderer, XRGB, 1, w.value, h.value))
    _screen.surf = Surface(_new_surface(0, w.value, h.value, 32, XRGB))
    _text_input()
    return _screen.surf


def _flip():
    s = _screen.surf.ptr.contents
    _texture_update(_screen.texture, None, s.pixels, s.pitch)
    _render_copy(_screen.renderer, _screen.texture, None, None)
    _present(_screen.renderer)


display = NS(init=lambda: _check(_init(0x20) == 0), set_mode=_set_mode, flip=_flip)
mouse = NS(set_visible=lambda on: _cursor(1 if on else 0))


def _smoothscale(src, size):
    out = Surface(_new_surface(0, size[0], size[1], 32, ARGB))
    _check(_stretch(src.ptr, None, out.ptr, None) == 0)
    return out


transform = NS(smoothscale=_smoothscale)
image = NS(load=lambda path: Surface(_img_load(path.encode())), save=lambda surf, path: _img_save(surf.ptr, path.encode()))


# ---------- text ----------

@lru_cache(maxsize=None)
def _font_file():
    for name in ("banana/banana/fonts/Inter-Regular.ttf", "**/DejaVuSans.ttf", "**/*.ttf"):
        found = sorted(glob.glob("/usr/share/" + name, recursive=True))
        if found:
            return found[0].encode()
    raise error("No font on this system")


class Font:
    def __init__(self, _name, size):
        # pygame's own font, which the screen was laid out for, is drawn at this share of the size asked for
        self.ptr = _check(_ttf_open(_font_file(), max(1, int(size * 0.6875))))
        self._cached = lru_cache(maxsize=256)(self._render)

    def _render(self, text, color):
        return Surface(_ttf_render(self.ptr, text.encode("utf-8", "replace"), _Color(*color[:3], 255)))

    def render(self, text, _antialias, color):
        return self._cached(text or " ", tuple(color))

    def size(self, text):
        w, h = _I(), _I()
        _ttf_size(self.ptr, text.encode("utf-8", "replace"), C.byref(w), C.byref(h))
        return w.value, h.value

    def get_height(self):
        return _ttf_height(self.ptr)

    def get_linesize(self):
        return _ttf_skip(self.ptr)


font = NS(init=lambda: _check(_ttf_init() == 0), Font=Font)


# ---------- input and time ----------

class Joystick:
    known = {}

    def __init__(self, index):
        self.ptr = _check(_joy_open(index))
        self.name = (_joy_name(self.ptr) or b"").decode("utf-8", "replace")
        Joystick.known[self.get_instance_id()] = self.name

    def get_name(self):
        return self.name

    def get_instance_id(self):
        return _joy_id(self.ptr)


joystick = NS(init=lambda: _check(_init(0x200) == 0), get_count=_joy_count, Joystick=Joystick)


def _event(raw):
    def at(kind, offset):
        return kind.from_buffer(raw, offset).value

    kind = at(C.c_uint32, 0)
    if kind == QUIT:
        return NS(type=kind)
    if kind == KEYDOWN:
        return NS(type=kind, key=at(C.c_int32, 20))
    if kind == TEXTINPUT:
        return NS(type=kind, text=bytes(raw[12:44]).split(b"\0")[0].decode("utf-8", "replace"))
    if kind not in (JOYAXISMOTION, JOYHATMOTION, JOYBUTTONDOWN, JOYBUTTONUP):
        return None
    joy, number = at(C.c_int32, 8), raw[12]
    ours = Joystick.known.get(joy) == PAD_NAME
    if kind == JOYAXISMOTION:
        # The RG DS Plus has nothing on the second stick's axes, which drift with the first
        return None if ours and number > 1 else NS(type=kind, instance_id=joy, axis=number, value=at(C.c_int16, 16) / 32767)
    if kind == JOYHATMOTION:
        v = raw[13]
        return NS(type=kind, instance_id=joy, hat=number, value=((v >> 1 & 1) - (v >> 3 & 1), (v & 1) - (v >> 2 & 1)))
    if ours and number in PAD_HAT:
        return NS(type=JOYHATMOTION, instance_id=joy, hat=0, value=PAD_HAT[number] if kind == JOYBUTTONDOWN else (0, 0))
    if ours and number not in PAD_BUTTONS:
        return None
    return NS(type=kind, instance_id=joy, button=PAD_BUTTONS[number] if ours else number)


def _get_events():
    raw, out = (C.c_uint8 * 128)(), []
    while _poll(raw):
        e = _event(raw)
        if e:
            out.append(e)
    return out


event = NS(get=_get_events, pump=_pump)
key = NS(set_repeat=lambda *_: None)


class Clock:
    def __init__(self):
        self.last = time.monotonic()

    def tick(self, fps=0):
        if fps:
            time.sleep(max(0, self.last + 1 / fps - time.monotonic()))
        self.last = time.monotonic()


# The standard module stays "time" in here: rommancer-ui.py reads pygame.time through the module below
_time = NS(Clock=Clock, get_ticks=_ticks)


def quit():
    _quit()


if __name__ == "__main__":
    # What "import pygame" finds in the program run from here
    names = {k: v for k, v in globals().items() if not k.startswith("_")}
    pygame = type(sys)("pygame")
    pygame.__dict__.update(names, time=_time)
    sys.modules["pygame"] = pygame
    sys.argv = sys.argv[1:]
    runpy.run_path(sys.argv[0], run_name="__main__")
