//! Development export of the same vector primitives passed to GDI+. Linked only into native tests.
use super::Type;
use crate::hud_layout::Plate;
use std::cell::RefCell;
use std::fmt::Write;

#[derive(Default)]
pub struct Drawing {
    elements: RefCell<String>,
    base: String,
}
fn paint(attr: &str, argb: u32) -> String {
    format!("{attr}=\"#{:06x}\" {attr}-opacity=\"{:.3}\"", argb & 0x00ff_ffff, (argb >> 24) as f32 / 255.0)
}
fn vertices(points: &[(f32, f32)]) -> String {
    points.iter().map(|(x, y)| format!("{x:.2},{y:.2}")).collect::<Vec<_>>().join(" ")
}
impl Drawing {
    pub fn clear(&mut self) {
        self.elements.get_mut().clear();
    }
    pub fn remember(&mut self) {
        self.base.clone_from(self.elements.get_mut());
    }
    pub fn restore(&mut self) {
        self.elements.get_mut().clone_from(&self.base);
    }
    pub fn line(&self, pts: &[(f32, f32)], color: u32, width: f32) {
        writeln!(
            self.elements.borrow_mut(),
            "<polyline points=\"{}\" fill=\"none\" {} stroke-width=\"{width:.2}\"/>",
            vertices(pts),
            paint("stroke", color)
        )
        .unwrap();
    }
    pub fn arc(&self, c: (f32, f32), radius: f32, start: f32, sweep: f32, color: u32, width: f32) {
        let polar = |deg: f32| (c.0 + radius * deg.to_radians().cos(), c.1 + radius * deg.to_radians().sin());
        let (x, y) = polar(start);
        let (end_x, end_y) = polar(start + sweep);
        writeln!(self.elements.borrow_mut(), "<path d=\"M{x:.2} {y:.2} A{radius:.2} {radius:.2} 0 {} {} {end_x:.2} {end_y:.2}\" fill=\"none\" {} stroke-width=\"{width:.2}\"/>", u8::from(sweep.abs() > 180.0), u8::from(sweep >= 0.0), paint("stroke", color)).unwrap();
    }
    pub fn dot(&self, x: f32, y: f32, r: f32, color: u32) {
        writeln!(
            self.elements.borrow_mut(),
            "<circle cx=\"{x:.2}\" cy=\"{y:.2}\" r=\"{r:.2}\" {}/>",
            paint("fill", color)
        )
        .unwrap();
    }
    pub fn polygon(&self, pts: &[(f32, f32)], fill: u32, edge: u32, width: f32) {
        writeln!(
            self.elements.borrow_mut(),
            "<polygon points=\"{}\" {} {} stroke-width=\"{width:.2}\"/>",
            vertices(pts),
            paint("fill", fill),
            paint("stroke", edge)
        )
        .unwrap();
    }
    pub fn label(&self, text: &str, r: Plate, style: Type, color: u32, centered: bool) {
        let (size, weight, slant) = match style {
            Type::Brand => (18, 700, "italic"),
            Type::Heading => (16, 700, "normal"),
            Type::Button => (14, 700, "normal"),
            Type::Body => (13, 400, "normal"),
            Type::Caption => (11, 400, "normal"),
        };
        let x = if centered { r.w / 2.0 } else { size as f32 * 0.15 };
        let align = if centered { "middle" } else { "start" };
        let text = text.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;");
        writeln!(self.elements.borrow_mut(), "<svg x=\"{:.2}\" y=\"{:.2}\" width=\"{:.2}\" height=\"{:.2}\" overflow=\"hidden\"><text x=\"{x:.2}\" y=\"{:.2}\" dominant-baseline=\"central\" text-anchor=\"{align}\" font-family=\"Segoe UI,Microsoft YaHei UI,PingFang SC,sans-serif\" font-size=\"{size}\" font-style=\"{slant}\" font-weight=\"{weight}\" {}>{text}</text></svg>", r.x, r.y, r.w, r.h, r.h/2.0, paint("fill",color)).unwrap();
    }
    pub fn document(&self, width: f32, height: f32, scale: f32) -> String {
        format!("<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"{:.0}\" height=\"{:.0}\" viewBox=\"0 0 {width:.2} {height:.2}\">\n{}</svg>\n", width*scale, height*scale, self.elements.borrow())
    }
}
