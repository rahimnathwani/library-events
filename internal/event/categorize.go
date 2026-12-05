package event

import "strings"

// Category is one filter pill. Keys are stable (stored in users' localStorage);
// labels can change freely.
type Category struct {
	Key, Label string
	// Keywords are matched case-insensitively as substrings, first against the
	// title, then against the source's own type/topic names. First rule wins,
	// so the list runs most specific first.
	Keywords []string
}

const OtherCategory = "other"

var Categories = []Category{
	{"storytime", "Storytime", []string{
		"storytime", "story time", "stories", "hora de cuentos", "cuentacuentos", "baby bounce",
		"toddler time", "baby time", "babytime", "lapsit", "lap sit", "rhyme", "wiggle", "paws for tales",
		"read to a dog", "paws to read", "puppy dog tales", "reading buddies", "stay and play", "stay & play", "morning play", "little artists", "early learning", "preschool", "playtime", "play & learn",
		"play and learn", "sing-along", "singalong", "bedtime", "pajama",
	}},
	{"bookclub", "Book Club", []string{"book club", "book group", "book discussion", "reading group", "círculo de lectores", "readers circle"}},
	{"language", "Language & ESL", []string{
		"esl", "ell ", "(ell)", "english", "let's chat", "english buddies", "english class", "english as a second", "conversation club",
		"conversation group", "clase de ingl", "citizenship", "ciudadan", "learn english", "practice english",
		"mandarin for", "spanish for", "cantonese", "language exchange", "talk time", "literacy", "tutoring",
		"homework help", "homework club",
	}},
	{"tech", "Tech Help", []string{
		"tech help", "tech drop", "tech support", "tech tuesday", "tech friday", "tech time", "ebook", "e-book", "tech tutor", "technology help", "computer", "digital literacy",
		"digital help", "smartphone", "iphone", "android", "ipad", "email basics", "internet basics",
		"cybersecurity", "chatgpt", "ai for", "artificial intelligence", "microsoft", "excel", "google docs",
		"appy hour", "device help", "online safety", " tech ", " tech:", "girls who code",
	}},
	{"stem", "STEM & Maker", []string{
		" stem", "steam", "science", "maker", "makerspace", "3d print", "robot", "coding", "code club",
		"engineering", "lego", "circuit", "laser cut", "cricut", "virtual reality", " vr", "astronomy",
		"telescope", "math", "chemistry", "mixed reality", "photo lab", "mushroom", "dinosaur", "reptile", "animal", "nature", "garden", "seed library",
	}},
	{"arts", "Arts & Crafts", []string{
		"craft", " art ", " arts", "ornament", "writing", "write", "memoir", "lace", "stained glass", "drawing", "draw ", "painting", "paint ", "watercolor", "sketch", "collage",
		"origami", "knit", "crochet", "sewing", "sew ", "embroider", "quilt", "stitch", "yarn", "bead",
		"jewelry", "calligraphy", "pottery", "clay", "zine", "journal", "scrapbook", "card making",
		"photography", "printmaking", "creative writing", "writing workshop", "writers", "poetry", "slime",
	}},
	{"games", "Games", []string{
		"game", "gaming", "chess", "dungeons", "d&d", "mahjong", "mah jong", "trivia", "pokémon", "pokemon",
		"magic: the gathering", "puzzle", "bingo", "nintendo", "minecraft", "video game", "esports",
	}},
	{"film", "Film", []string{"film", "movie", "cinema", "screening", "documentary", "anime"}},
	{"music", "Music & Performance", []string{
		"music", "concert", "performance", "perform", "danc", "puppet", "magic show", "magician",
		"theater", "theatre", "comedy", "circus", "ukulele", "guitar", "piano", "jazz", "choir", " sing",
		"drum", "orchestra", "opera", " show", "carol",
	}},
	{"wellness", "Health & Wellness", []string{
		"yoga", "tai chi", "qigong", "meditat", "mindful", "wellness", "fitness", "exercise", "health",
		"walking", "zumba", "stretch", "mental", "medicare", "medi-cal", "blood pressure", "nutrition",
		"cooking", "food",
	}},
	{"career", "Career & Money", []string{
		"career", " job", "resume", "college", "scholarship", "résumé", "interview", "employment", "business", "entrepreneur",
		"financ", "money", " tax", "invest", "retirement", "budget", "credit", "planner", "small business",
	}},
	{"talks", "Talks & Authors", []string{
		"author", "talk", "lecture", "presentation", "panel", "dialogue", "conversation with", "in conversation",
		"meet ", "book launch", "reading by", "history", "speaker", "discussion", "forum", "webinar",
	}},
	{"services", "Services & Resources", []string{
		"services", "service", "resource", "legal", "lawyer", "attorney", "housing", "benefits", "immigration",
		"tabling", "free meal", "lunch at the library", "snack", "food pantry", "social worker", "notary",
		"passport", "voter", "census", "bookmobile", "mobile library", "book sale", "library card", "outreach", "veteran",
		"book a librarian", "clinic", "study hall", "finals", "genealogy", "library closes", "library hours", "closes at", "donation day", "blood drive", "giveaway", "bookstore", "study space", "study session", "cram", "closure", "closed", "commission", "board meeting",
	}},
	{"social", "Social & Clubs", []string{
		"club", "social", "meetup", "meet-up", "hangout", "hang out", "circle", "gathering", "volunte",
		"celebrat", "festival", "party", "holiday", "commemorat", "teen space", "teen lounge", "tea time",
		"advisory", "santa", "trade", "swap", "takeover",
	}},
}

var categoryLabel = func() map[string]string {
	m := map[string]string{OtherCategory: "Other"}
	for _, c := range Categories {
		m[c.Key] = c.Label
	}
	return m
}()

// Categorize picks one category for an event: title first, because titles
// are specific ("Lego Club" is STEM, not social), then the source's own type
// names, which are coarse but cover titles that say nothing ("Drop-In!").
func Categorize(title string, hints ...string) string {
	if k := match(" " + strings.ToLower(title) + " "); k != "" {
		return k
	}
	for _, h := range hints {
		if k := match(" " + strings.ToLower(h) + " "); k != "" {
			return k
		}
	}
	return OtherCategory
}

func match(s string) string {
	for _, c := range Categories {
		for _, kw := range c.Keywords {
			if strings.Contains(s, kw) {
				return c.Key
			}
		}
	}
	return ""
}

// Audiences maps a source's audience labels ("Children, ages 0-5", "Teens",
// "Adults, ages 18+", "All ages", "Families") to the kids/teens/adults set
// the frontend filters on. Order is fixed; duplicates are dropped.
func Audiences(labels ...string) []string {
	var kids, teens, adults bool
	for _, l := range labels {
		s := strings.ToLower(l)
		switch {
		case strings.Contains(s, "all ages") || strings.Contains(s, "everyone") || strings.Contains(s, "all audiences"):
			kids, teens, adults = true, true, true
		case strings.Contains(s, "tween"):
			kids, teens = true, true
		case strings.Contains(s, "teen") || strings.Contains(s, "young adult") || strings.Contains(s, "youth"):
			teens = true
		case strings.Contains(s, "famil"):
			kids, adults = true, true
		case strings.Contains(s, "child") || strings.Contains(s, "kid") || strings.Contains(s, "baby") ||
			strings.Contains(s, "babies") || strings.Contains(s, "toddler") || strings.Contains(s, "preschool") ||
			strings.Contains(s, "infant") || strings.Contains(s, "school age") || strings.Contains(s, "school-age") ||
			strings.Contains(s, "elementary") || strings.Contains(s, "early literacy") || strings.Contains(s, "juvenile"):
			kids = true
		case strings.Contains(s, "adult") || strings.Contains(s, "senior") || strings.Contains(s, "older") ||
			strings.Contains(s, "parent") || strings.Contains(s, "caregiver"):
			adults = true
		}
	}
	var out []string
	if kids {
		out = append(out, "kids")
	}
	if teens {
		out = append(out, "teens")
	}
	if adults {
		out = append(out, "adults")
	}
	return out
}

// CategoryLabels is written to index.json so the frontend never hard-codes
// the list.
type CategoryDef struct {
	Key   string `json:"key"`
	Label string `json:"label"`
}

func CategoryDefs() []CategoryDef {
	out := make([]CategoryDef, 0, len(Categories)+1)
	for _, c := range Categories {
		out = append(out, CategoryDef{c.Key, c.Label})
	}
	return append(out, CategoryDef{OtherCategory, categoryLabel[OtherCategory]})
}
