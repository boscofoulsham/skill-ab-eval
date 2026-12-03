# VHS script for the README GIF: https://github.com/charmbracelet/vhs
# Run: vhs demo.tape
Output demo.gif
Set FontSize 14
Set Width 1100
Set Height 720
Set TypingSpeed 40ms

Hide
Type "cd $(mktemp -d) && mkdir -p my-skill && printf -- '---\nname: careful-coder\ndescription: Read the tests first.\n---\nRead the tests before changing code.\n' > my-skill/SKILL.md && clear"
Enter
Show

Type "npx skill-ab-eval init"
Enter
Sleep 3s
Type "npx skill-ab-eval run --skill ./my-skill --dry-run --n 10"
Enter
Sleep 8s
