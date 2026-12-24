using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.Runtime.InteropServices;
using System.Windows.Forms;
using Microsoft.Win32;

namespace EvaHubConnect
{
    // The look of the web console for WinForms: its colours, its sheet of pictures and its stepped corners.
    // Everything is drawn in cells of whole pixels, so frames and pictures stay sharp at every display scale.
    internal static class Pixel
    {
        // Neutral greys, light and dark. Blue is for everything you can act on: the main button, what is chosen and
        // what waits for you. Green is fine, red is a problem, all else is grey. Orange is left to the hamster.
        internal static readonly Color OnAccent = Hex(0xFFFFFE), Stop = Hex(0xA1261D), OnStop = Hex(0xFFF7F6);
        internal static bool Dark { get; private set; }
        internal static Color Page, Card, Soft, Bar, Code, Face, Ink, Muted, Accent, Link, Ok, Bad, Chip, OkSoft, TodoSoft, BadSoft;
        internal static Color Line, Edge, Waiting;
        static Color AccentOver, AccentEdge, AccentLine, FaceOver, FaceEdge, OffText, Shelf, Shade;
        static readonly Dictionary<int, Color> Other = new Dictionary<int, Color>();

        // Places in hamster.png, which the web console uses as well.
        static readonly string[] Poses = { "heart", "laptop", "phone", "chat", "key", "check", "alert", "sleep", "find", "down" };
        static readonly string[] Icons = { "laptop", "phone", "chat", "key", "list", "disk", "server", "paw", "folder", "folder-open",
            "trash", "search", "pc-online", "pc-recent", "pc-offline", "pc-paused", "pc-pending", "sun", "moon", "monitor" };
        internal static readonly Rectangle Peek = new Rectangle(40, 176, 32, 19), Head = new Rectangle(74, 176, 32, 20),
            Word = new Rectangle(110, 190, 54, 9);
        internal static readonly Size Hamster = new Size(82, 85);
        static readonly Bitmap Sheet = Load();
        static readonly Dictionary<Tuple<Rectangle, int, int>, Bitmap> Enlarged = new Dictionary<Tuple<Rectangle, int, int>, Bitmap>();

        static Pixel() { Use(false); }

        internal static void Use(bool dark)
        {
            Dark = dark;
            Other.Clear();
            // Backgrounds and texts of controls. No value may appear twice, light and dark included: see Recolour.
            Page = Pick(0xF3F3F3, 0x1E1E1E);
            Card = Pick(0xFFFFFF, 0x252526);
            Soft = Pick(0xF2F2F2, 0x2D2D2E);
            Bar = Pick(0xE6E6E6, 0x181818);
            Code = Pick(0xEDEDED, 0x171717);
            Face = Pick(0xFEFEFE, 0x343436);
            Chip = Pick(0xE2E2E2, 0x3A3A3C);
            Ink = Pick(0x1F1F1F, 0xE4E4E4);
            Muted = Pick(0x5C5C5C, 0xA9A9AB);
            Accent = Pick(0x005FB8, 0x0078D4);
            Link = Pick(0x005FB7, 0x62B5FF);
            Ok = Pick(0x1A7431, 0x7FCF83);
            OkSoft = Pick(0xDCF3E0, 0x1F3A24);
            TodoSoft = Pick(0xDCEBFA, 0x17344F);
            Bad = Pick(0xB3261E, 0xFF8F80);
            BadSoft = Pick(0xFDE2DF, 0x4A2220);
            // Only ever drawn.
            Line = Hex(dark ? 0x3F3F41 : 0xD4D4D4);
            Edge = Hex(dark ? 0x6E6E70 : 0x8A8A8A);
            Shelf = Hex(dark ? 0x6A6A6C : 0x8A8A8A);
            Shade = Hex(dark ? 0x5A5A5C : 0xBDBDBD);
            Waiting = Accent;
            AccentOver = Hex(dark ? 0x026EC1 : 0x0258A8);
            AccentEdge = Hex(dark ? 0x005A9E : 0x00457F);
            AccentLine = Hex(dark ? 0x003F70 : 0x00335F);
            FaceOver = Hex(dark ? 0x424245 : 0xF0F0F0);
            FaceEdge = Hex(dark ? 0x28282A : 0xDCDCDC);
            OffText = Hex(dark ? 0x929294 : 0x6F6F6F);
        }

        static Color Pick(int light, int dark)
        {
            Color now = Hex(Dark ? dark : light);
            Other[Hex(Dark ? light : dark).ToArgb()] = now;
            return now;
        }

        // An open window finds its new colours by the old ones. Parents come first:
        // a control without a colour of its own has then already taken over the new one.
        internal static void Recolour(Control control)
        {
            Color color;
            if (Other.TryGetValue(control.BackColor.ToArgb(), out color)) control.BackColor = color;
            if (Other.TryGetValue(control.ForeColor.ToArgb(), out color)) control.ForeColor = color;
            var list = control as ListView;
            if (list != null)
                foreach (ListViewItem item in list.Items)
                    if (Other.TryGetValue(item.ForeColor.ToArgb(), out color)) item.ForeColor = color;
            if (control.IsHandleCreated && HasNativeParts(control)) DressNative(control);
            foreach (Control child in control.Controls) Recolour(child);
            control.Invalidate();
        }

        // Title bar and scroll bars belong to Windows, which has them in dark as well.
        internal static void Dress(Control control)
        {
            if (HasNativeParts(control))
            {
                control.HandleCreated += delegate { DressNative(control); };
                if (control.IsHandleCreated) DressNative(control);
            }
            foreach (Control child in control.Controls) Dress(child);
        }

        static bool HasNativeParts(Control control)
        {
            var area = control as ScrollableControl;
            return control is Form || control is ListView || control is TextBox || (area != null && area.AutoScroll);
        }

        [DllImport("uxtheme.dll", CharSet = CharSet.Unicode)]
        static extern int SetWindowTheme(IntPtr window, string name, string ids);
        [DllImport("dwmapi.dll")]
        static extern int DwmSetWindowAttribute(IntPtr window, int attribute, ref int value, int size);

        static void DressNative(Control control)
        {
            try
            {
                int on = Dark ? 1 : 0;
                if (!(control is Form)) SetWindowTheme(control.Handle, Dark ? "DarkMode_Explorer" : null, null);
                // The number was 19 before Windows 10 2004. Older versions know neither and keep their bar.
                else if (DwmSetWindowAttribute(control.Handle, 20, ref on, 4) != 0) DwmSetWindowAttribute(control.Handle, 19, ref on, 4);
            }
            catch (DllNotFoundException) { }
            catch (EntryPointNotFoundException) { }
        }

        static Color Hex(int rgb) { return Color.FromArgb(rgb >> 16, rgb >> 8 & 255, rgb & 255); }

        static Bitmap Load()
        {
            using (var data = typeof(Pixel).Assembly.GetManifestResourceStream("EvaHubConnect.hamster.png"))
            {
                if (data == null) return null;
                using (var image = Image.FromStream(data)) return new Bitmap(image);
            }
        }

        internal static Rectangle Pose(string mark)
        {
            int i = Array.IndexOf(Poses, mark);
            return new Rectangle(new Point(i % 5 * 84, i / 5 * 88), Hamster);
        }

        internal static Rectangle Icon(string name)
        {
            return new Rectangle(110 + Array.IndexOf(Icons, name) * 14, 176, 12, 12);
        }

        // Most icons and the name are plain shapes, which take the given colour.
        internal static bool Draw(Graphics g, Rectangle part, int x, int y, int cell, Color tint = default(Color))
        {
            if (Sheet == null) return false;
            Bitmap image;
            var key = Tuple.Create(part, cell, tint.ToArgb());
            if (!Enlarged.TryGetValue(key, out image)) Enlarged[key] = image = Enlarge(part, cell, tint);
            g.DrawImage(image, x, y, image.Width, image.Height);
            return true;
        }

        // Cell by cell, so that no edge is blurred.
        static Bitmap Enlarge(Rectangle part, int cell, Color tint)
        {
            var image = new Bitmap(part.Width * cell, part.Height * cell);
            using (var g = Graphics.FromImage(image))
                for (int y = 0; y < part.Height; y++)
                    for (int x = 0; x < part.Width; x++)
                    {
                        Color color = Sheet.GetPixel(part.X + x, part.Y + y);
                        if (color.A > 0) Paint(g, tint.IsEmpty ? color : tint, x * cell, y * cell, cell, cell);
                    }
            return image;
        }

        internal static void Paint(Graphics g, Color color, int x, int y, int width, int height)
        {
            using (var brush = new SolidBrush(color)) g.FillRectangle(brush, x, y, width, height);
        }

        // The edge on which the hamster sits when it is not on a card.
        internal static void Ledge(Graphics g, int x, int y, int cell)
        {
            Paint(g, Shelf, x + 9 * cell, y, 64 * cell, 2 * cell);
        }

        internal static bool Title(Graphics g, int cell)
        {
            return Draw(g, Word, cell, cell, cell, Shade) && Draw(g, Word, 0, 0, cell, Ink);
        }

        // A rectangle whose corners are stairs of the given number of steps.
        internal static void Fill(Graphics g, Color color, Rectangle r, int cell, int steps)
        {
            for (int i = 0; i <= steps; i++)
                Paint(g, color, r.X + (steps - i) * cell, r.Y + i * cell, r.Width - 2 * (steps - i) * cell, r.Height - 2 * i * cell);
        }

        internal static void Box(Graphics g, Rectangle r, int cell, int steps, Color line, Color fill)
        {
            Fill(g, line, r, cell, steps);
            Fill(g, fill, Rectangle.Inflate(r, -cell, -cell), cell, steps - 1);
        }

        internal static Color Behind(Control control)
        {
            return control.Parent == null ? Page : control.Parent.BackColor;
        }

        // Frame a control in its own background colour. The corners show what lies behind it.
        internal static void Frame(Control box, int cell, int steps, Func<Color> line)
        {
            box.Paint += (s, e) => {
                e.Graphics.Clear(Behind(box));
                Box(e.Graphics, box.ClientRectangle, cell, steps, line(), box.BackColor);
            };
        }

        // Cut the corners of a small label.
        internal static void Notch(Label label, int cell)
        {
            label.Paint += (s, e) => {
                int right = label.Width - cell, bottom = label.Height - cell;
                foreach (var corner in new[] { new Point(0, 0), new Point(right, 0), new Point(0, bottom), new Point(right, bottom) })
                    Paint(e.Graphics, Behind(label), corner.X, corner.Y, cell, cell);
            };
        }

        internal static void Tone(Label label, string tone)
        {
            label.BackColor = tone == "ok" ? OkSoft : tone == "todo" ? TodoSoft : tone == "bad" ? BadSoft : Chip;
            label.ForeColor = tone == "ok" ? Ok : tone == "todo" ? Link : tone == "bad" ? Bad : tone == "info" ? Ink : Muted;
        }

        static Color Mix(Color a, Color b, double part)
        {
            return Color.FromArgb((int)(a.R + (b.R - a.R) * part), (int)(a.G + (b.G - a.G) * part), (int)(a.B + (b.B - a.B) * part));
        }

        const TextFormatFlags OneLine = TextFormatFlags.SingleLine | TextFormatFlags.VerticalCenter;

        internal static void Button(Graphics g, PixelButton button, bool over, bool down)
        {
            int cell = button.Cell;
            Rectangle area = button.ClientRectangle, picture = button.Picture;
            Color face = button.BackColor, text = button.Enabled ? button.ForeColor : OffText;
            g.Clear(Behind(button));
            if (button.Tab)
            {
                bool open = face.ToArgb() == Page.ToArgb();
                if (over && !open) { face = Line; text = Ink; }
                Fill(g, face, new Rectangle(0, 0, area.Width, area.Height + 2 * cell), cell, 2);
                if (open) Paint(g, Accent, 2 * cell, 0, area.Width - 4 * cell, 2 * cell);
            }
            else if (face.ToArgb() == Behind(button).ToArgb()) // only a sign, no frame
            {
                if (over) { Fill(g, Line, area, cell, 1); text = Ink; }
                if (down) area.Y += cell;
            }
            else
            {
                bool first = face.ToArgb() == Accent.ToArgb(), plain = face.ToArgb() == Face.ToArgb();
                Color line = !button.Enabled ? Line : first ? AccentLine : plain ? Edge : Mix(face, Color.Black, 0.5);
                Color edge = first ? AccentEdge : plain ? FaceEdge : Mix(face, Color.Black, 0.3);
                if (!button.Enabled) face = plain ? Soft : Chip;
                else if (over) face = first ? AccentOver : plain ? FaceOver : Mix(face, Color.White, 0.1);
                Box(g, area, cell, 1, line, face);
                if (down) area.Y += cell;
                else if (button.Enabled) Paint(g, edge, cell, area.Height - 2 * cell, area.Width - 2 * cell, cell);
            }
            const TextFormatFlags format = OneLine | TextFormatFlags.HorizontalCenter;
            if (!picture.IsEmpty)
            {
                int width = (button.Text == "" ? 0 : TextRenderer.MeasureText(g, button.Text, button.Font, area.Size, format).Width) + button.PictureSpace;
                int left = Math.Max(button.Text == "" ? 0 : 2 * cell, (area.Width - width) / 2);
                Draw(g, picture, left, area.Y + (area.Height - picture.Height * cell) / 2, cell, text);
                area = new Rectangle(left + button.PictureSpace, area.Y, width - button.PictureSpace, area.Height);
            }
            TextRenderer.DrawText(g, button.Text, button.Font, area, text, format);
            if (!button.FocusCue) return;
            area = Rectangle.Inflate(button.ClientRectangle, -2 * cell, -2 * cell);
            using (var pen = new Pen(text, cell) { Alignment = PenAlignment.Inset }) g.DrawRectangle(pen, area);
        }

        static readonly string[] Tick = { "....#", "...##", "##.#.", ".##.." };

        internal static void Mark(Graphics g, int x, int y, int cell, bool on, bool round, bool enabled)
        {
            bool full = on && !round && enabled;
            Box(g, new Rectangle(x, y, 9 * cell, 9 * cell), cell, round ? 2 : 1, full ? AccentLine : enabled ? Edge : Line,
                full ? Accent : enabled ? Card : Chip);
            if (!on) return;
            if (round) { Box(g, new Rectangle(x + 2 * cell, y + 2 * cell, 5 * cell, 5 * cell), cell, 1, enabled ? AccentLine : OffText, enabled ? Accent : OffText); return; }
            for (int row = 0; row < Tick.Length; row++)
                for (int column = 0; column < 5; column++)
                    if (Tick[row][column] == '#') Paint(g, enabled ? OnAccent : OffText, x + (2 + column) * cell, y + (3 + row) * cell, cell, cell);
        }

        internal static Size ChoiceSize(ButtonBase choice, int cell)
        {
            var text = TextRenderer.MeasureText(choice.Text, choice.Font);
            return new Size(11 * cell + text.Width, Math.Max(9 * cell, text.Height));
        }

        internal static void Choice(Graphics g, ButtonBase choice, bool on, bool round, int cell, bool focus)
        {
            g.Clear(Behind(choice));
            Mark(g, 0, (choice.Height - 9 * cell) / 2, cell, on, round, choice.Enabled);
            var area = new Rectangle(11 * cell, 0, choice.Width - 11 * cell, choice.Height);
            TextRenderer.DrawText(g, choice.Text, choice.Font, area, choice.Enabled ? choice.ForeColor : OffText, OneLine | TextFormatFlags.Left);
            if (focus) ControlPaint.DrawFocusRectangle(g, area, Ink, Behind(choice));
        }

        // Text that is cut off where its column or box ends.
        internal static void Cell(Graphics g, string text, Font font, Rectangle area, Color color)
        {
            TextRenderer.DrawText(g, text, font, area, color, OneLine | TextFormatFlags.Left | TextFormatFlags.EndEllipsis | TextFormatFlags.NoPrefix);
        }

        internal static void Arrow(Graphics g, int x, int y, int cell, bool enabled)
        {
            for (int row = 0; row < 4; row++) Paint(g, enabled ? Edge : Line, x + row * cell, y + row * cell, (7 - 2 * row) * cell, cell);
        }
    }

    // Dark or light: like Windows, unless the button at the top of the window says otherwise.
    internal static class Appearance
    {
        const string Themes = @"HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize";
        static readonly string[] Names = { "auto", "light", "dark" }, Titles = { "跟随系统", "浅色", "深色" }, Icons = { "monitor", "sun", "moon" };
        static int choice;
        static bool saves;
        static string Store { get { return Path.Combine(HubCore.EvaDir, "appearance"); } }
        internal static string Title { get { return "外观：" + Titles[choice]; } }
        internal static Rectangle Icon { get { return Pixel.Icon(Icons[choice]); } }

        static bool WindowsIsDark
        {
            get
            {
                try { return Equals(Registry.GetValue(Themes, "AppsUseLightTheme", 1), 0); }
                catch (IOException) { return false; }
                catch (System.Security.SecurityException) { return false; }
            }
        }

        internal static void Load()
        {
            saves = true;
            try { choice = Math.Max(0, Array.IndexOf(Names, File.ReadAllText(Store).Trim())); }
            catch (IOException) { }
            catch (UnauthorizedAccessException) { }
            Refresh();
        }

        // True if the colours are now others.
        internal static bool Refresh()
        {
            bool dark = choice == 2 || (choice == 0 && WindowsIsDark);
            if (dark == Pixel.Dark) return false;
            Pixel.Use(dark);
            return true;
        }

        // Leaving "like Windows" starts with the other colours, so that every click shows.
        internal static void Next()
        {
            int first = WindowsIsDark ? 1 : 2;
            choice = choice == 0 ? first : choice == first ? 3 - first : 0;
            if (!saves) return;
            try
            {
                Directory.CreateDirectory(HubCore.EvaDir);
                File.WriteAllText(Store, Names[choice]);
            }
            catch (IOException) { } // lasts until the program ends
            catch (UnauthorizedAccessException) { }
        }
    }

    internal sealed class PixelPanel : Panel
    {
        internal PixelPanel() { DoubleBuffered = ResizeRedraw = true; }
    }

    internal class PixelTable : TableLayoutPanel
    {
        internal PixelTable() { DoubleBuffered = ResizeRedraw = true; }
    }

    // WinForms measures nested wrapping rows at their minimum width when
    // determining preferred height. Fit each card to the actual row heights.
    // The hamster can sit at the left side, on the lower edge.
    internal sealed class PixelCard : PixelTable
    {
        readonly int cell;
        readonly Padding space;
        string pose = "";
        internal string Pose { set { pose = value; Invalidate(); } }
        internal int HamsterRoom { get { return Padding.Left - space.Left; } }

        internal PixelCard(int size, Padding padding)
        {
            cell = size;
            Padding = space = padding;
            BackColor = Pixel.Card;
            Dock = DockStyle.Top;
            ColumnCount = 1;
            ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100f));
            Pixel.Frame(this, cell, 2, () => Pixel.Line);
        }

        internal void ShowHamster(bool show)
        {
            Padding = new Padding(space.Left + (show ? Pixel.Hamster.Width * cell + space.Left : 0), space.Top, space.Right, space.Bottom);
            MinimumSize = new Size(0, show ? (Pixel.Hamster.Height + 5) * cell : 0);
        }

        protected override void OnLayout(LayoutEventArgs e)
        {
            base.OnLayout(e);
            if (!Visible || Width == 0) return;
            int height = Padding.Vertical;
            foreach (Control child in Controls)
                if (child.Visible) height += child.Height + child.Margin.Vertical;
            height = Math.Max(height, MinimumSize.Height);
            if (height != Height) Height = height;
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            base.OnPaint(e);
            if (HamsterRoom > 0) Pixel.Draw(e.Graphics, Pixel.Pose(pose), space.Left, Height - (Pixel.Hamster.Height + 1) * cell, cell);
        }
    }

    // Covers a list without entries: the hamster and a sentence about the next step.
    internal sealed class PixelHint : Control
    {
        readonly int cell;
        string pose = "";

        internal PixelHint(int size)
        {
            SetStyle(ControlStyles.Selectable, false);
            DoubleBuffered = ResizeRedraw = true;
            TabStop = Visible = false;
            Dock = DockStyle.Fill;
            ForeColor = Pixel.Muted;
            cell = size;
        }

        internal void Say(string text, string mark)
        {
            Text = text;
            pose = mark;
            Visible = text != "";
            Invalidate();
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            const TextFormatFlags format = TextFormatFlags.HorizontalCenter | TextFormatFlags.WordBreak;
            int tall = (Pixel.Hamster.Height + 2) * cell, space = 5 * cell, left = (Width - Pixel.Hamster.Width * cell) / 2;
            var text = TextRenderer.MeasureText(e.Graphics, Text, Font, new Size(Width - 2 * space, Height), format);
            bool room = Height >= tall + text.Height + 3 * space;
            int top = (Height - text.Height - (room ? tall + space : 0)) / 2;
            if (room && Pixel.Draw(e.Graphics, Pixel.Pose(pose), left, top, cell))
            {
                top += tall + space;
                Pixel.Ledge(e.Graphics, left, top - space - 2 * cell, cell);
            }
            TextRenderer.DrawText(e.Graphics, Text, Font, new Rectangle(space, top, Width - 2 * space, text.Height), ForeColor, format);
        }
    }

    // One picture of the sheet. The text stands in for it if the program was built without the sheet.
    internal sealed class Sprite : Control
    {
        readonly int cell;
        Rectangle part;
        internal Rectangle Part { set { part = value; Invalidate(); } }

        internal Sprite(Rectangle picture, int size)
        {
            SetStyle(ControlStyles.Selectable, false);
            DoubleBuffered = true;
            TabStop = false;
            part = picture;
            cell = size;
            int shade = part == Pixel.Word ? 1 : 0;
            Size = new Size((part.Width + shade) * cell, (part.Height + shade) * cell);
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            if (!(part == Pixel.Word ? Pixel.Title(e.Graphics, cell) : Pixel.Draw(e.Graphics, part, 0, 0, cell)))
                TextRenderer.DrawText(e.Graphics, Text, Font, Point.Empty, ForeColor);
        }
    }

    // With a high contrast theme the controls keep the drawing of Windows.
    internal sealed class PixelButton : Button
    {
        internal int Cell = 2;
        internal bool Tab;
        Rectangle picture;
        internal Rectangle Picture { get { return picture; } set { picture = value; Invalidate(); } }
        bool over;
        internal int PictureSpace { get { return picture.IsEmpty ? 0 : (picture.Width + (Text == "" ? 0 : 3)) * Cell; } }
        internal bool FocusCue { get { return Focused && ShowFocusCues; } }

        internal PixelButton() { DoubleBuffered = ResizeRedraw = true; }
        public override Size GetPreferredSize(Size proposed) { return base.GetPreferredSize(proposed) + new Size(PictureSpace, 0); }
        protected override void OnMouseEnter(EventArgs e) { over = true; base.OnMouseEnter(e); }
        protected override void OnMouseLeave(EventArgs e) { over = false; base.OnMouseLeave(e); }
        protected override void OnPaint(PaintEventArgs e)
        {
            if (SystemInformation.HighContrast) base.OnPaint(e);
            else Pixel.Button(e.Graphics, this, over && Enabled, over && Capture);
        }
    }

    internal sealed class PixelCheck : CheckBox
    {
        internal int Cell = 2;
        internal PixelCheck() { DoubleBuffered = ResizeRedraw = true; }
        public override Size GetPreferredSize(Size proposed)
        {
            return SystemInformation.HighContrast ? base.GetPreferredSize(proposed) : Pixel.ChoiceSize(this, Cell);
        }
        protected override void OnPaint(PaintEventArgs e)
        {
            if (SystemInformation.HighContrast) base.OnPaint(e);
            else Pixel.Choice(e.Graphics, this, Checked, false, Cell, Focused && ShowFocusCues);
        }
    }

    internal sealed class PixelRadio : RadioButton
    {
        internal int Cell = 2;
        internal PixelRadio() { DoubleBuffered = ResizeRedraw = true; }
        public override Size GetPreferredSize(Size proposed)
        {
            return SystemInformation.HighContrast ? base.GetPreferredSize(proposed) : Pixel.ChoiceSize(this, Cell);
        }
        protected override void OnPaint(PaintEventArgs e)
        {
            if (SystemInformation.HighContrast) base.OnPaint(e);
            else Pixel.Choice(e.Graphics, this, Checked, true, Cell, Focused && ShowFocusCues);
        }
    }

    internal sealed class PixelBar : ProgressBar
    {
        internal int Cell = 2;
        internal PixelBar()
        {
            SetStyle(ControlStyles.UserPaint | ControlStyles.AllPaintingInWmPaint | ControlStyles.OptimizedDoubleBuffer, true);
        }
        protected override void OnPaint(PaintEventArgs e)
        {
            e.Graphics.Clear(Pixel.Behind(this));
            Pixel.Box(e.Graphics, ClientRectangle, Cell, 1, Pixel.Edge, Pixel.Card);
            int done = (int)((Width - 2L * Cell) * (Value - Minimum) / Math.Max(1, Maximum - Minimum));
            for (int x = 0; x < done; x += 4 * Cell)
                Pixel.Paint(e.Graphics, Pixel.Accent, Cell + x, Cell, Math.Min(3 * Cell, done - x), Height - 2 * Cell);
        }
    }

    // Windows paints the arrow of a flat box in light grey, whatever the colours of the box.
    internal sealed class PixelCombo : ComboBox
    {
        internal int Cell = 2;
        internal PixelCombo()
        {
            DropDownStyle = ComboBoxStyle.DropDownList;
            FlatStyle = FlatStyle.Flat;
            if (SystemInformation.HighContrast) return;
            DrawMode = DrawMode.OwnerDrawFixed;
            SetStyle(ControlStyles.UserPaint | ControlStyles.AllPaintingInWmPaint | ControlStyles.OptimizedDoubleBuffer | ControlStyles.ResizeRedraw, true);
        }
        protected override void OnPaint(PaintEventArgs e)
        {
            int arrow = Width - 8 * Cell;
            e.Graphics.Clear(BackColor);
            Pixel.Cell(e.Graphics, Text, Font, new Rectangle(0, 0, arrow - Cell, Height), Enabled ? ForeColor : Pixel.Muted);
            Pixel.Arrow(e.Graphics, arrow, (Height - 4 * Cell) / 2, Cell, Enabled);
        }
        protected override void OnDrawItem(DrawItemEventArgs e)
        {
            bool on = (e.State & DrawItemState.Selected) != 0;
            Pixel.Paint(e.Graphics, on ? Pixel.Chip : BackColor, e.Bounds.X, e.Bounds.Y, e.Bounds.Width, e.Bounds.Height);
            if (e.Index >= 0) Pixel.Cell(e.Graphics, GetItemText(Items[e.Index]), Font, e.Bounds, ForeColor);
        }
        // The control of Windows also paints on its own when it is opened, closed or changed.
        protected override void OnSelectedIndexChanged(EventArgs e) { base.OnSelectedIndexChanged(e); Invalidate(); }
        protected override void OnDropDownClosed(EventArgs e) { base.OnDropDownClosed(e); Invalidate(); }
        protected override void OnGotFocus(EventArgs e) { base.OnGotFocus(e); Invalidate(); }
        protected override void OnLostFocus(EventArgs e) { base.OnLostFocus(e); Invalidate(); }
    }

    // Windows only has light headers for lists, and it chooses the colours of selected rows itself.
    internal sealed class PixelList : ListView
    {
        internal int Cell = 2;
        internal int Wide = -1; // the column that takes the room the others leave
        readonly Strip strip;

        internal PixelList()
        {
            View = View.Details;
            FullRowSelect = true;
            HideSelection = false;
            BorderStyle = BorderStyle.None;
            DoubleBuffered = true;
            OwnerDraw = !SystemInformation.HighContrast;
            strip = new Strip(this);
        }

        void DrawHead(Graphics g, Rectangle area)
        {
            Pixel.Paint(g, Pixel.Soft, area.X, area.Y, area.Width, area.Height);
            Pixel.Paint(g, Pixel.Line, area.X, area.Bottom - Cell, area.Width, Cell);
        }

        protected override void OnDrawColumnHeader(DrawListViewColumnHeaderEventArgs e)
        {
            DrawHead(e.Graphics, e.Bounds);
            Pixel.Paint(e.Graphics, Pixel.Line, e.Bounds.Right - Cell, e.Bounds.Y, Cell, e.Bounds.Height);
            Pixel.Cell(e.Graphics, e.Header.Text, Font, new Rectangle(e.Bounds.X + 2 * Cell, e.Bounds.Y, e.Bounds.Width - 4 * Cell, e.Bounds.Height - Cell), Pixel.Muted);
        }

        protected override void OnDrawSubItem(DrawListViewSubItemEventArgs e)
        {
            var area = new Rectangle(e.Bounds.X, e.Bounds.Y, e.Header.Width, e.Bounds.Height);
            Pixel.Paint(e.Graphics, e.Item.Selected ? Pixel.Chip : BackColor, area.X, area.Y, area.Width, area.Height);
            int left = area.X + 2 * Cell;
            if (e.ColumnIndex == 0)
            {
                if (e.Item.Selected) Pixel.Paint(e.Graphics, Pixel.Accent, area.X, area.Y, Cell, area.Height);
                if (CheckBoxes)
                {
                    // Where Windows expects the box, so that a click finds it.
                    left = e.Item.GetBounds(ItemBoundsPortion.Icon).X;
                    Pixel.Mark(e.Graphics, left - 9 * Cell, area.Y + (area.Height - 9 * Cell) / 2, Cell, e.Item.Checked, false, true);
                    left += 2 * Cell;
                }
            }
            Pixel.Cell(e.Graphics, e.SubItem.Text, Font, Rectangle.FromLTRB(left, area.Y, area.Right - Cell, area.Bottom), e.Item.ForeColor);
        }

        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            if (OwnerDraw) strip.Follow();
        }

        protected override void OnSizeChanged(EventArgs e)
        {
            base.OnSizeChanged(e);
            if (Wide < 0) return;
            int room = Width - SystemInformation.VerticalScrollBarWidth;
            foreach (ColumnHeader column in Columns) if (column.Index != Wide) room -= column.Width;
            Columns[Wide].Width = Math.Max(90 * Cell, room);
        }

        // The header is a window of its own. Windows fills the part behind the last column.
        sealed class Strip : NativeWindow
        {
            readonly PixelList list;
            internal Strip(PixelList owner) { list = owner; }

            [DllImport("user32.dll")]
            static extern IntPtr SendMessage(IntPtr window, int message, IntPtr first, IntPtr second);

            internal void Follow()
            {
                try
                {
                    IntPtr header = SendMessage(list.Handle, 0x101F, IntPtr.Zero, IntPtr.Zero); // LVM_GETHEADER
                    ReleaseHandle();
                    if (header != IntPtr.Zero) AssignHandle(header);
                }
                catch (DllNotFoundException) { }
                catch (EntryPointNotFoundException) { }
            }

            protected override void WndProc(ref Message m)
            {
                base.WndProc(ref m);
                if (m.Msg != 0xF) return; // WM_PAINT
                int used = 0;
                foreach (ColumnHeader column in list.Columns) used += column.Width;
                using (var g = Graphics.FromHwnd(Handle))
                {
                    var all = Rectangle.Ceiling(g.VisibleClipBounds);
                    if (all.Right > used) list.DrawHead(g, new Rectangle(used, 0, all.Right - used, all.Bottom));
                }
            }
        }
    }

    internal sealed class PixelMenu : ProfessionalColorTable
    {
        internal static void Dress(ToolStrip menu)
        {
            if (SystemInformation.HighContrast) return;
            menu.Renderer = new ToolStripProfessionalRenderer(new PixelMenu()) { RoundedEdges = false };
            menu.ForeColor = Pixel.Ink;
        }
        public override Color ToolStripDropDownBackground { get { return Pixel.Card; } }
        public override Color ImageMarginGradientBegin { get { return Pixel.Card; } }
        public override Color ImageMarginGradientMiddle { get { return Pixel.Card; } }
        public override Color ImageMarginGradientEnd { get { return Pixel.Card; } }
        public override Color MenuBorder { get { return Pixel.Edge; } }
        public override Color MenuItemBorder { get { return Pixel.Chip; } }
        public override Color MenuItemSelected { get { return Pixel.Chip; } }
        public override Color SeparatorDark { get { return Pixel.Line; } }
        public override Color SeparatorLight { get { return Pixel.Card; } }
        public override Color CheckBackground { get { return Pixel.Accent; } }
        public override Color CheckSelectedBackground { get { return Pixel.Accent; } }
        public override Color CheckPressedBackground { get { return Pixel.Accent; } }
        public override Color ButtonSelectedBorder { get { return Pixel.Edge; } }
    }
}
