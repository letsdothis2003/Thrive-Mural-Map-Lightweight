// Settings for the keyless mural map. Can be kept public
export const MURAL_MAP_CONFIG = {
  // Published spreadsheet CSV used to load mural records in the browser.
  CSV_URL:
    "https://docs.google.com/spreadsheets/d/e/2PACX-1vQGG7nJALaHS51jJ7BEcfeu-MqPPoTXUo5hkJd1NE-tTn9W76gduRp5dPDoOEsQMFbd8LYm4Oq8-R9_/pub?output=csv",
  // Initial map view before a visitor searches or selects a mural.
  DEFAULT_CENTER: { lat: 40.7128, lng: -74.006 },
  DEFAULT_ZOOM: 11,
};

// Optional hand-authored tours; an empty list leaves tour cards data-driven.
export const MURAL_TOURS = [];
