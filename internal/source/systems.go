package source

import "strings"

// All lists every system the scraper publishes, roughly by population served.
// IDs are file names and localStorage keys: never rename one once published.
//
// Not covered (see README): Santa Clara City, Redwood City, Livermore and
// Alameda only expose a week-long RSS feed (their sites 403 everything
// else), and South San Francisco and Menlo Park have no feed at all.
func All() []System {
	return []System{
		// --- BiblioCommons ---
		SFPL(),
		BiblioCommons("sjpl", "San José Public Library", "SJPL", "https://www.sjpl.org/events", "sjpl"),
		BiblioCommons("oakland", "Oakland Public Library", "OPL", "https://oaklandlibrary.org/events", "oaklandlibrary"),
		BiblioCommons("sccl", "Santa Clara County Library District", "SCCLD", "https://sccld.org/events", "sccl"),
		BiblioCommons("ccclib", "Contra Costa County Library", "CCCL", "https://ccclib.org/events", "ccclib"),
		BiblioCommons("aclibrary", "Alameda County Library", "ACL", "https://aclibrary.org/events", "aclibrary"),
		BiblioCommons("smcl", "San Mateo County Libraries", "SMCL", "https://smcl.org/events", "smcl"),
		BiblioCommons("marin", "Marin County Free Library", "MCFL", "https://marinlibrary.org/events", "marinlibrary"),
		BiblioCommons("paloalto", "Palo Alto City Library", "PACL", "https://library.cityofpaloalto.org/events", "paloalto"),
		BiblioCommons("pleasanton", "Pleasanton Public Library", "Pleasanton", "https://www.cityofpleasantonca.gov/our-city/library", "pleasantonlibrary"),

		// --- LibraryCalendar ---
		LibraryCalendar("sonoma", "Sonoma County Library", "SCL", "https://events.sonomalibrary.org", "events.sonomalibrary.org"),
		LibraryCalendar("hayward", "Hayward Public Library", "Hayward", "https://hayward.librarycalendar.com", "hayward.librarycalendar.com"),

		// --- Communico ---
		Communico("solano", "Solano County Library", "Solano", "https://solanolibrary.libnet.info/events", "solanolibrary"),
		Communico("berkeley", "Berkeley Public Library", "BPL", "https://berkeleypubliclibrary.libnet.info/events", "berkeleypubliclibrary"),
		Communico("napa", "Napa County Library", "Napa", "https://napalibrary.libnet.info/events", "napalibrary"),

		// --- LibCal ---
		LibCal("sunnyvale", "Sunnyvale Public Library", "Sunnyvale", "https://sunnyvale.libcal.com/calendar", LibCalConfig{
			Sub: "sunnyvale", Calendars: []int{13025},
			Branches: []Branch{{ID: "main", Name: "Sunnyvale Public Library"}},
		}),
		LibCal("smpl", "San Mateo Public Library", "SMPL", "https://sanmateopublic.libcal.com/calendar", LibCalConfig{
			Sub: "sanmateopublic", Calendars: []int{12176, 16089},
			Branches: []Branch{
				{ID: "main", Name: "Main Library"},
				{ID: "hillsdale", Name: "Hillsdale", Keywords: []string{"hillsdale"}},
				{ID: "marina", Name: "Marina", Keywords: []string{"marina"}},
			},
		}),
		LibCal("mountainview", "Mountain View Public Library", "MVPL", "https://mountainview.libcal.com/calendar", LibCalConfig{
			Sub: "mountainview", Calendars: []int{8800, 8985},
			Branches: []Branch{
				{ID: "main", Name: "Mountain View Public Library"},
				{ID: "bookmobile", Name: "Mobile Library", Keywords: []string{"mobile library", "bookmobile"}},
			},
		}),
		LibCal("burlingame", "Burlingame Public Library", "Burlingame", "https://burlingame.libcal.com/calendar", LibCalConfig{
			Sub: "burlingame", Calendars: []int{6897},
			Branches: []Branch{
				{ID: "main", Name: "Main Library"},
				{ID: "easton", Name: "Easton", Keywords: []string{"easton"}},
			},
		}),
		LibCal("losgatos", "Los Gatos Library", "Los Gatos", "https://losgatosca.libcal.com/calendar", LibCalConfig{
			Sub: "losgatosca", Calendars: []int{11830},
			Branches: []Branch{{ID: "main", Name: "Los Gatos Library"}},
		}),
		LibCal("millvalley", "Mill Valley Public Library", "Mill Valley", "https://millvalleylibrary.libcal.com/calendar", LibCalConfig{
			Sub: "millvalleylibrary", Calendars: []int{17002},
			Branches: []Branch{{ID: "main", Name: "Mill Valley Public Library"}},
		}),

		// --- City iCal feeds ---
		ICal("richmond", "Richmond Public Library", "RPL", "https://www.richmondca.gov/calendar.aspx?CID=17", ICalConfig{
			FeedURL:  "https://www.richmondca.gov/common/modules/iCalendar/iCalendar.aspx?catID=17&feed=calendar",
			EventURL: func(uid string) string { return "https://www.richmondca.gov/Calendar.aspx?EID=" + uid },
			Branches: []Branch{
				{ID: "main", Name: "Main Library", Keywords: []string{"auditorium branch", "main library", "civic center"}},
				{ID: "bayview", Name: "Bayview", Keywords: []string{"bayview"}},
				{ID: "westside", Name: "West Side", Keywords: []string{"west side"}},
			},
		}),
		ICal("dalycity", "Daly City Public Library", "DCPL", "https://www.dalycity.org/calendar.aspx?CID=22", ICalConfig{
			FeedURL:  "https://www.dalycity.org/common/modules/iCalendar/iCalendar.aspx?catID=22&feed=calendar",
			EventURL: func(uid string) string { return "https://www.dalycity.org/Calendar.aspx?EID=" + uid },
			Branches: []Branch{
				{ID: "serramonte", Name: "Serramonte Main", Keywords: []string{"serramonte"}},
				{ID: "bayshore", Name: "Bayshore", Keywords: []string{"bayshore"}},
				{ID: "westlake", Name: "Westlake", Keywords: []string{"westlake"}},
				{ID: "johndaly", Name: "John Daly", Keywords: []string{"john daly"}},
			},
		}),
		ICal("sanrafael", "San Rafael Public Library", "SRPL", "https://srpubliclibrary.org/events/", ICalConfig{
			FeedURL: "https://sanrafael.gov/events.ics",
			// Citywide feed; library events carry a "Library" category.
			Keep: func(v vevent) bool {
				for _, c := range strings.Split(v.get("CATEGORIES"), ",") {
					if strings.TrimSpace(c) == "Library" {
						return true
					}
				}
				return false
			},
			Branches: []Branch{
				{ID: "downtown", Name: "Downtown", Keywords: []string{"downtown"}},
				{ID: "northgate", Name: "Northgate", Keywords: []string{"northgate"}},
				{ID: "pickleweed", Name: "Pickleweed", Keywords: []string{"pickleweed"}},
				{ID: "online", Name: "Online", Keywords: []string{"online"}},
			},
		}),
	}
}
