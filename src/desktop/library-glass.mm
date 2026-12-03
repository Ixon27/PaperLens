#import <AppKit/AppKit.h>
#import <QuartzCore/QuartzCore.h>
#import <objc/runtime.h>
#include <node_api.h>

#include <algorithm>
#include <cmath>
#include <cstring>

// Declare only the public setters we use so older SDKs can still build the addon.
@protocol PaperLensGlassStyle
@property CGFloat cornerRadius;
@property NSInteger style;
@property(copy) NSColor* tintColor;
@end

namespace {

NSView* IgnoreGlassHit(id, SEL, NSPoint) { return nil; }

Class GlassClass() {
  if (@available(macOS 26.0, *)) {
    static Class glass = []() -> Class {
      Class effect = NSClassFromString(@"NSGlassEffectView");
      if (!effect) return Nil;
      Class view = objc_allocateClassPair(effect, "PaperLensLibraryGlassView", 0);
      if (!view) return Nil;
      SEL hitTest = @selector(hitTest:);
      Method method = class_getInstanceMethod([NSView class], hitTest);
      class_addMethod(view, hitTest, reinterpret_cast<IMP>(&IgnoreGlassHit),
                      method_getTypeEncoding(method));
      objc_registerClassPair(view);
      return view;
    }();
    return glass;
  }
  return Nil;
}

napi_value Boolean(napi_env env, bool value) {
  napi_value result;
  napi_get_boolean(env, value, &result);
  return result;
}

NSView* WindowContent(napi_env env, napi_value arg) {
  void* bytes;
  size_t length;
  if (napi_get_buffer_info(env, arg, &bytes, &length) != napi_ok ||
      length != sizeof(void*)) return nil;
  void* pointer;
  std::memcpy(&pointer, bytes, sizeof(pointer));
  // Only the main process supplies BrowserWindow.getNativeWindowHandle().
  NSView* view = (__bridge NSView*)pointer;
  return view.window.contentView == view ? view : nil;
}

napi_value IsSupported(napi_env env, napi_callback_info) {
  return Boolean(env, [NSThread isMainThread] && GlassClass() != Nil);
}

napi_value SetBackdrop(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2];
  bool dark;
  if (![NSThread isMainThread] || !GlassClass() ||
      napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc != 2 ||
      napi_get_value_bool(env, argv[1], &dark) != napi_ok) return Boolean(env, false);
  NSView* root = WindowContent(env, argv[0]);
  if (!root) return Boolean(env, false);

  NSColor* fill = dark ? [NSColor colorWithSRGBRed:21/255.0 green:25/255.0 blue:35/255.0 alpha:1]
                       : [NSColor colorWithSRGBRed:237/255.0 green:242/255.0 blue:250/255.0 alpha:1];
  // Chromium's compositor supports alpha, but only over this opaque app surface.
  // Also set NSWindow itself so a missing compositor frame cannot expose the desktop.
  root.window.backgroundColor = fill;
  root.window.opaque = YES;
  root.layer.backgroundColor = fill.CGColor;
  return Boolean(env, true);
}

bool ReadShape(napi_env env, napi_value value, double (&points)[5]) {
  uint32_t length;
  if (napi_get_array_length(env, value, &length) != napi_ok || length != 5) return false;
  for (uint32_t i = 0; i < length; ++i) {
    napi_value number;
    if (napi_get_element(env, value, i, &number) != napi_ok ||
        napi_get_value_double(env, number, &points[i]) != napi_ok ||
        !std::isfinite(points[i])) return false;
  }
  return points[2] > 0 && points[3] > 0 && points[4] >= 0;
}

char sidebarKey;
char toolsKey;

bool UpdateShape(napi_env env, NSView* root, const void* key, napi_value value) {
  double points[5];
  const auto& [x, y, width, height, cornerRadius] = points;
  NSRect bounds = root.bounds;
  NSRect frame = NSZeroRect;
  if (ReadShape(env, value, points)) {
    const CGFloat top = root.isFlipped ? NSMinY(bounds) + y : NSMaxY(bounds) - y - height;
    frame = NSIntersectionRect(bounds, NSMakeRect(NSMinX(bounds) + x, top, width, height));
  }

  NSView<PaperLensGlassStyle>* shape = objc_getAssociatedObject(root, key);
  if (NSIsEmptyRect(frame)) {
    if (shape) {
      [shape removeFromSuperview];
      objc_setAssociatedObject(root, key, nil, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
    }
    return false;
  }

  if (!shape) {
    shape = [[GlassClass() alloc] initWithFrame:frame];
    shape.wantsLayer = YES;
    shape.style = 0;  // NSGlassEffectViewStyleRegular.
    if (key == &sidebarKey) {
      shape.tintColor = [NSColor colorWithName:nil dynamicProvider:^NSColor*(NSAppearance* appearance) {
        bool dark = [[appearance bestMatchFromAppearancesWithNames:@[NSAppearanceNameAqua, NSAppearanceNameDarkAqua]]
            isEqualToString:NSAppearanceNameDarkAqua];
        return dark ? [NSColor colorWithSRGBRed:0.22 green:0.27 blue:0.36 alpha:0.32]
                    : [NSColor colorWithSRGBRed:0.72 green:0.79 blue:0.89 alpha:0.34];
      }];
    }
    // Direct glass subviews stay behind Chromium's compositor when it reorders content.
    [root addSubview:shape positioned:NSWindowBelow relativeTo:nil];
    objc_setAssociatedObject(root, key, shape, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
  } else if (!NSEqualRects(shape.frame, frame)) {
    shape.frame = frame;
  }

  const CGFloat radius = std::min(cornerRadius, std::min(NSWidth(frame), NSHeight(frame)) / 2);
  if (shape.cornerRadius != radius) shape.cornerRadius = radius;
  return shape.superview == root;
}

napi_value SetShapes(napi_env env, napi_callback_info info) {
  size_t argc = 3;
  napi_value argv[3];
  if (![NSThread isMainThread] || !GlassClass() ||
      napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc != 3) {
    return Boolean(env, false);
  }
  NSView* root = WindowContent(env, argv[0]);
  if (!root) return Boolean(env, false);
  const bool sidebar = UpdateShape(env, root, &sidebarKey, argv[1]);
  const bool tools = UpdateShape(env, root, &toolsKey, argv[2]);
  return Boolean(env, sidebar || tools);
}

}  // namespace

NAPI_MODULE_INIT() {
  const napi_property_descriptor methods[] = {
      {"isSupported", nullptr, IsSupported, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"setBackdrop", nullptr, SetBackdrop, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"setShapes", nullptr, SetShapes, nullptr, nullptr, nullptr, napi_default, nullptr},
  };
  napi_define_properties(env, exports, sizeof(methods) / sizeof(methods[0]), methods);
  return exports;
}
